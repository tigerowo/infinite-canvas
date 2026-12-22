package repository

import (
	"encoding/json"
	"errors"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/tigerowo/infinite-canvas/model"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// SaveStorageObject 保存存储对象记录。
func SaveStorageObject(object model.StorageObject, source string) (model.StorageObject, error) {
	db, err := DB()
	if err != nil {
		return model.StorageObject{}, err
	}
	if source == "" { return object, db.Save(&object).Error }
	err = db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(&object).Error; err != nil { return err }
		return tx.Create(&model.StorageObjectRef{ObjectID: object.ID, Source: source}).Error
	})
	return object, err
}

// GetStorageObject 根据 ID 获取存储对象。
func GetStorageObject(id string) (model.StorageObject, error) {
	db, err := DB()
	if err != nil {
		return model.StorageObject{}, err
	}
	var object model.StorageObject
	err = db.First(&object, "id = ? AND (gc_at IS NULL OR gc_at <> -3)", id).Error
	return object, err
}

// DeleteStorageObjectRecord 删除存储对象记录（软删除）。
func DeleteStorageObjectRecord(id string) error {
	db, err := DB()
	if err != nil {
		return err
	}
	return db.Delete(&model.StorageObject{}, "id = ?", id).Error
}

var StorageWake = make(chan struct{}, 1)
var storageLock = clause.Locking{Strength:"UPDATE"}
var ErrMediaDeleting = errors.New("云端文件删除处理中")
var ErrMissingMedia = errors.New("引用的云端文件已删除或正在删除")
type missingAssetFiles struct { error; IDs map[string]bool }
var fileID = regexp.MustCompile(`^(?:server:|/api/files/|https?://[^?#]+/)([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})(?:/content|\.[^/?#]+)?(?:[?#].*)?$`)

func WakeStorage() { select { case StorageWake <- struct{}{}: default: } }

func mediaTx(owner string, write func(*gorm.DB, map[string]string) error, media ...*model.CanvasMedia) error {
	db, err := DB()
	if err != nil { return err }
	var removed []string
	err = db.Transaction(func(tx *gorm.DB) error {
		sources := map[string]string{}
		if err := write(tx, sources); err != nil { return err }
		for _, src := range slices.Sorted(maps.Keys(sources)) {
			raw := sources[src]
			ids := map[string]bool{}
			public := map[string][]string{}
			var visit func(any, string)
			visit = func(v any, field string) {
				switch x := v.(type) {
				case map[string]any:
					for k, child := range x {
						if k == "metadata" {
							switch x["type"] {
							case "image", "panorama", "video", "audio": k = "media"
							}
						}
						if k == "content" && (field == "media" || field == "videoEdit" || field == "mediaSize") { k = "url" }
						visit(child, k)
					}
				case []any:
					for _, child := range x { visit(child, field) }
				case string:
					switch field {
					case "storageKey", "coverStorageKey", "references", "url", "urls", "dataUrl", "coverUrl", "imageUrl", "imageUrls", "videoUrl", "audioUrl", "image_url", "image_urls", "video_url", "audio_url", "firstFrame", "lastFrame", "videoReferences", "audioReferences", "thumbnails":
					default: return
					}
					m := fileID.FindStringSubmatch(x)
					if m == nil { return }
					if strings.HasPrefix(x, "http") {
						if i := strings.IndexAny(x, "?#"); i >= 0 { x = x[:i] }
						public[m[1]] = append(public[m[1]], x)
					} else { ids[m[1]] = true }
				}
			}
			elements := strings.HasPrefix(src,"elements:")
			undo := len(media) > 0 && (elements || strings.HasPrefix(src, "undo:"))
			if undo {
				keys := media[0].Held
				if elements { keys = media[0].Elements.Held }
				for _, key := range keys { visit(key, "storageKey") }
			} else if strings.Contains(raw,"server:") || strings.ContainsAny(raw,"/\\") {
				var data any
				if err := json.Unmarshal([]byte(raw), &data); err != nil { return err }
				visit(data, "storageKey")
			}
			for id := range public { if ids[id] { delete(public, id) } }
			if len(public)>0 {
				var files []model.StorageObject
				if err:=tx.Select("id","public_url").Where("id IN ?",slices.Collect(maps.Keys(public))).Find(&files).Error; err!=nil { return err }
				for _,o:=range files {
					if i := strings.IndexAny(o.PublicURL, "?#"); i >= 0 { o.PublicURL = o.PublicURL[:i] }
					if o.PublicURL != "" && slices.Contains(public[o.ID], o.PublicURL) { ids[o.ID] = true }
				}
			}
			studio := undo && !elements && media[0].Studio && media[0].Held != nil
			release := map[string]bool{}
			if studio {
				media[0].Held = nil
				// 并行上传还未返回的文件不能按输入框快照释放。
				for _, key := range media[0].Removed { release[key] = true }
			}
			var old, drop []string
			if e:=tx.Model(&model.StorageObjectRef{}).Clauses(storageLock).Where("source=?",src).Pluck("object_id",&old).Error; e!=nil { return e }
			for _,id:=range old {
				if !ids[id] && (!studio || release["server:"+id]) {
					drop = append(drop, id)
				} else if studio && ids[id] {
					media[0].Held = append(media[0].Held, "server:"+id)
				}
				delete(ids,id)
			}
			held := len(old) - len(drop)
			if len(ids)>0 {
				var files []model.StorageObject
				q := tx.Clauses(storageLock).Select("id","deleted_at","gc_at").Where("id IN ?",slices.Collect(maps.Keys(ids)))
				if studio || elements { q = q.Where("created_by = ?", owner) }
				if e:=q.Order("id").Find(&files).Error; e!=nil { return e }
				add := make([]model.StorageObjectRef, 0, len(files))
				for _,o:=range files {
					if o.DeletedAt!="" {
						if !undo && o.GCAt!=nil && *o.GCAt!=-3 { return ErrMediaDeleting }
						continue
					}
					delete(ids,o.ID)
					if o.GCAt!=nil { add=append(add,model.StorageObjectRef{ObjectID:o.ID,Source:src}) }
				}
				if len(ids)>0 && !undo {
					if strings.HasPrefix(src,"assets:") { return &missingAssetFiles{ErrMissingMedia, ids} }
					return ErrMissingMedia
				}
				if len(add) > 0 {
					if studio {
						for _, ref := range add { media[0].Held = append(media[0].Held, "server:"+ref.ObjectID) }
					}
					insert := tx
					if studio || elements { insert = tx.Clauses(clause.OnConflict{DoNothing: true}) }
					if err := insert.CreateInBatches(add, 400).Error; err != nil { return err }
					held += len(add)
				}
			}
			if undo && !elements { media[0].Watch = held > 0 }
			if len(drop)>0 {
				q := tx.Where("source=?",src)
				if len(drop) < len(old) || (!undo || media[0].Studio) && strings.HasPrefix(src, "undo:"+owner+":studio-") { q = q.Where("object_id IN ?", drop) }
				if e:=q.Delete(&model.StorageObjectRef{}).Error; e!=nil { return e }
				removed=append(removed,drop...)
			}
		}
		if len(media) > 0 && owner != "" {
			for _, key := range media[0].Removed {
				if id, ok := strings.CutPrefix(key, "server:"); ok && len(id) == 36 && fileID.MatchString(key) { removed = append(removed, id) }
			}
		}
		if len(removed)==0 { return nil }
		q:=tx.Model(&model.StorageObject{}).Where("id IN ? AND gc_at >= -1 AND deleted_at = ''", uniqueTrimmedValues(removed...))
		if owner!="" { q=q.Where("created_by=?",owner) }
		if len(media)>0 && len(media[0].Keep)>0 {
			var keys, urls []string
			for _, k := range media[0].Keep {
				if strings.HasPrefix(k,"server:") { keys=append(keys,strings.TrimPrefix(k,"server:")); continue }
				if i:=strings.IndexAny(k,"?#"); i>=0 { k=k[:i] }
				if strings.HasPrefix(k,"http") { urls=append(urls,k) }
			}
			return q.Update("gc_at",gorm.Expr("CASE WHEN id IN ? OR public_url IN ? THEN CAST(? AS DECIMAL(19,0)) ELSE 0 END",keys,urls,time.Now().Add(time.Minute).UnixMilli())).Error
		}
		return q.Where("gc_at <> 0").Update("gc_at", 0).Error
	})
	if err==nil && len(removed)>0 { WakeStorage() }
	return err
}

func QueueStorageDelete(id, owner string) error {
	db, err := DB()
	if err != nil { return err }
	r := db.Model(&model.StorageObject{}).Where("id=? AND created_by=? AND gc_at = -1",id,owner).Update("gc_at",0)
	if r.Error == nil && r.RowsAffected > 0 { WakeStorage() }
	return r.Error
}

func RecoverStorageDeletes(db *gorm.DB) ([]string, error) {
	if err := db.Model(&model.StorageObject{}).Where("gc_at = -2").Update("gc_at", 0).Error; err != nil { return nil, err }
	var sources []string
	err := db.Model(&model.StorageObjectRef{}).Distinct("source").Where("source LIKE ?", "undo:%").Pluck("source", &sources).Error
	return sources, err
}

func UpdateStorageHistory(source string, media ...*model.CanvasMedia) error {
	owner := strings.SplitN(source,":",3)[1]
	return mediaTx(owner,func(tx *gorm.DB, refs map[string]string) error {
		refs[source]=""
		if len(media)>0 && media[0].Elements != nil {
			refs["elements:"+owner+":"+media[0].Elements.Client]=""
		}
		return nil
	}, media...)
}

// 已完成的结果和下一批领取记录一起提交，所有云端请求都在事务外。
func ClaimStorageDeletes(db *gorm.DB, now time.Time, id string, limit int, done []model.StorageObject) (batch []model.StorageObject, wait time.Duration, err error) {
	err = db.Transaction(func(tx *gorm.DB) error {
		if e := FinishStorageDelete(tx, 0, done...); e != nil { return e }
		q := tx.Clauses(storageLock).Where("gc_at >= 0 AND attempts < 5 AND NOT EXISTS (SELECT 1 FROM storage_object_refs r WHERE r.object_id = storage_objects.id)")
		if id != "" { q = q.Where("id = ? AND (gc_at <= ? OR deleted_at <> '')", id, now.UnixMilli()) }
		if e := q.Order("gc_at, id").Limit(limit).Find(&batch).Error; e != nil { return e }
		if len(batch) == 0 { wait = -1; return nil }
		at := now.UTC().Format(time.RFC3339Nano)
		ids := make([]string, 0, len(batch))
		for i, o := range batch {
			if id == "" && *o.GCAt > now.UnixMilli() {
				if i == 0 { wait = time.UnixMilli(*o.GCAt).Sub(now) }
				batch = batch[:i]
				break
			}
			ids = append(ids, o.ID)
			if o.DeletedAt == "" { batch[i].DeletedAt = at }
		}
		if len(ids) == 0 { return nil }
		var ref model.StorageObjectRef
		if e := tx.Clauses(storageLock).Where("object_id IN ?", ids).Limit(1).Find(&ref).Error; e != nil { return e }
		if ref.ObjectID != "" { batch = nil; return nil }
		r := tx.Model(&model.StorageObject{}).Where("id IN ? AND gc_at >= 0", ids).Updates(map[string]any{
			"gc_at": -2, "deleted_at": gorm.Expr("CASE WHEN deleted_at = '' THEN ? ELSE deleted_at END", at),
		})
		if r.Error == nil && r.RowsAffected != int64(len(ids)) { return ErrMediaDeleting }
		return r.Error
	})
	return
}

func FinishStorageDelete(db *gorm.DB, retry int64, done ...model.StorageObject) error {
	var private, public [][]any
	for _, o := range done {
		key := []any{o.ID, o.DeletedAt}
		if o.PublicURL == "" { private = append(private, key) } else { public = append(public, key) }
	}
	const match = "gc_at = -2 AND (id, deleted_at) IN ?"
	if retry != 0 {
		o := done[0]
		return db.Model(&model.StorageObject{}).Where(match, append(private,public...)).Updates(map[string]any{"gc_at":retry,"attempts":o.Attempts+1}).Error
	}
	if len(public)>0 {
		if err := db.Model(&model.StorageObject{}).Where(match, public).Updates(map[string]any{
			"gc_at":-3,"object_key":nil,"provider_id":"","bucket":"","storage_target":"","created_by":"","sha256":"",
		}).Error; err != nil { return err }
	}
	if len(private)==0 { return nil }
	return db.Where(match, private).Delete(&model.StorageObject{}).Error
}
