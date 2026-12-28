package repository

import (
	"cmp"
	"strings"

	"github.com/tigerowo/infinite-canvas/model"
	"gorm.io/gorm"
)

func DeletedGenerationLogKeys(userID string, row any) ([]string, error) {
	db, err := DB()
	if err != nil { return nil, err }
	var deleted []struct{ ID, TaskID string }
	if err := db.Model(row).Select("id", "task_id").Where("user_id = ? AND deleted_at <> ?", userID, "").Find(&deleted).Error; err != nil { return nil, err }
	keys := make([]string, 0, len(deleted)*2)
	for _, item := range deleted { keys = append(keys, item.ID, item.TaskID) }
	return uniqueTrimmedValues(keys...), nil
}

func ListVideoGenerationLogs(userID string, limit int) ([]model.VideoGenerationLog, error) {
	db, err := DB()
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 500
	}
	var logs []model.VideoGenerationLog
	err = db.Where("user_id = ? AND deleted_at = ?", userID, "").Order("created_at DESC").Limit(limit).Find(&logs).Error
	return logs, err
}

func HasAnyVideoGenerationLog(userID string) (bool, error) {
	db, err := DB()
	if err != nil {
		return false, err
	}
	var count int64
	err = db.Model(&model.VideoGenerationLog{}).Where("user_id = ?", userID).Count(&count).Error
	return count > 0, err
}

func UpsertVideoGenerationLogs(userID string, logs []model.VideoGenerationLog) error {
	for _, item := range logs {
		item.UserID = userID
		if err := saveMediaLog(&item, "video", userID, &item.ID, item.TaskID, item.VideoID, item.PayloadJSON); err != nil { return err }
	}
	return nil
}

func SoftDeleteVideoGenerationLog(userID string, id string, deletedAt string) error {
	return dropMediaLogs(&model.VideoGenerationLog{}, "video", userID, []string{id}, deletedAt, true)
}

func SoftDeleteVideoGenerationLogs(userID string, ids []string, deletedAt string, inputs *model.CanvasMedia) error {
	return dropMediaLogs(&model.VideoGenerationLog{}, "video", userID, uniqueTrimmedValues(ids...), deletedAt, false, inputs)
}

func CleanupDeletedVideoGenerationLogs(before string) error {
	db, err := DB()
	if err != nil {
		return err
	}
	return db.Where("deleted_at <> ? AND deleted_at < ?", "", before).Delete(&model.VideoGenerationLog{}).Error
}

func ListImageGenerationLogs(userID string, limit int) ([]model.ImageGenerationLog, error) {
	db, err := DB()
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 500
	}
	var logs []model.ImageGenerationLog
	err = db.Where("user_id = ? AND deleted_at = ?", userID, "").Order("created_at DESC").Limit(limit).Find(&logs).Error
	return logs, err
}

func HasAnyImageGenerationLog(userID string) (bool, error) {
	db, err := DB()
	if err != nil {
		return false, err
	}
	var count int64
	err = db.Model(&model.ImageGenerationLog{}).Where("user_id = ?", userID).Count(&count).Error
	return count > 0, err
}

func UpsertImageGenerationLogs(userID string, logs []model.ImageGenerationLog) error {
	for _, item := range logs {
		item.UserID = userID
		if err := saveMediaLog(&item, "image", userID, &item.ID, item.TaskID, item.ImageID, item.PayloadJSON); err != nil { return err }
	}
	return nil
}

func SoftDeleteImageGenerationLog(userID string, id string, deletedAt string) error {
	return dropMediaLogs(&model.ImageGenerationLog{}, "image", userID, []string{id}, deletedAt, true)
}

func SoftDeleteImageGenerationLogs(userID string, ids []string, deletedAt string, inputs *model.CanvasMedia) error {
	return dropMediaLogs(&model.ImageGenerationLog{}, "image", userID, uniqueTrimmedValues(ids...), deletedAt, false, inputs)
}

// 查重和引用更新在同一事务完成，防止并发保存恢复已删除的记录。
func saveMediaLog(row any, kind, owner string, id *string, task, media, payload string) error {
	if strings.TrimSpace(*id) == "" { return nil }
	keys := uniqueTrimmedValues(*id, task, media)
	return mediaTx(owner, func(tx *gorm.DB, refs map[string]string) error {
		var matches []struct{ ID, TaskID, MediaID, DeletedAt string }
		err := tx.Model(row).Clauses(storageLock).Select("id, task_id, "+kind+"_id AS media_id, deleted_at").
			Where("user_id = ? AND (id IN ? OR task_id IN ? OR "+kind+"_id IN ?)", owner, keys, keys, keys).
			Order("id").Find(&matches).Error
		if err != nil { return err }
		var byID, byTask, byMedia string
		for _, m := range matches {
			if m.DeletedAt != "" { return nil }
			if m.ID == *id { byID = m.ID }
			if task != "" && m.TaskID == task && byTask == "" { byTask = m.ID }
			if media != "" && m.MediaID == media && byMedia == "" { byMedia = m.ID }
		}
		existing := cmp.Or(byID, byTask, byMedia)
		*id = cmp.Or(existing, *id)
		refs[kind+":"+*id] = payload
		if existing == "" { return tx.Create(row).Error }
		return tx.Model(row).Where("user_id = ?", owner).Select("*").Updates(row).Error
	})
}

func dropMediaLogs(row any, kind, owner string, keys []string, at string, single bool, media ...*model.CanvasMedia) error {
	if len(keys) == 0 { return nil }
	if len(media)>0 && media[0]==nil { media=nil }
	return mediaTx(owner, func(tx *gorm.DB, refs map[string]string) error {
		var ids []string
		q := tx.Model(row).Clauses(storageLock).
			Where("user_id = ? AND (id IN ? OR task_id IN ? OR "+kind+"_id IN ?)", owner, keys, keys, keys)
		if single { q = q.Limit(1) }
		if err := q.Order("id").Pluck("id", &ids).Error; err != nil { return err }
		if len(ids) == 0 { return nil }
		if len(media)>0 { refs["undo:"+owner+":"+media[0].Session] = "" }
		for _, id := range ids { refs[kind+":"+id] = "" }
		return tx.Model(row).Where("id IN ?", ids).Updates(map[string]any{
			"deleted_at": at, "updated_at": at, "payload_json": "",
		}).Error
	},media...)
}

func CleanupDeletedImageGenerationLogs(before string) error {
	db, err := DB()
	if err != nil {
		return err
	}
	return db.Where("deleted_at <> ? AND deleted_at < ?", "", before).Delete(&model.ImageGenerationLog{}).Error
}
