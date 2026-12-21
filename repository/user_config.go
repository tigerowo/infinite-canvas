package repository

import (
	"encoding/json"
	"errors"
	"time"

	"github.com/tigerowo/infinite-canvas/model"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func userConfigTimestamp() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

func GetUserConfig(userID string, fields ...string) (model.UserConfig, bool, error) {
	db, err := DB()
	if err != nil {
		return model.UserConfig{}, false, err
	}

	var config model.UserConfig
	err = db.Select(fields).First(&config, "user_id = ?", userID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return model.UserConfig{}, false, nil
	}
	if err != nil {
		return model.UserConfig{}, false, err
	}
	return config, true, nil
}

func SaveUserConfig(config model.UserConfig) (model.UserConfig, error) {
	db, err := DB()
	if err != nil {
		return config, err
	}

	config.UpdatedAt = userConfigTimestamp()
	return config, db.Omit("AssetData").Save(&config).Error
}

func SaveUserAssets(owner string, raw []byte, at string) ([]byte, error) {
	var delta struct {
		Assets []json.RawMessage
		Removed []string
		ReportMissing bool
		Edits map[string]map[string]json.RawMessage
	}
	if err := json.Unmarshal(raw, &delta); err != nil { return nil, err }
	err := mediaTx(owner, func(tx *gorm.DB, refs map[string]string) error {
		row := model.UserConfig{UserID: owner, CreatedAt: at, UpdatedAt: at}
		if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row).Error; err != nil { return err }
		if err := tx.Clauses(storageLock).Select("user_id", "asset_data").First(&row, "user_id=?", owner).Error; err != nil { return err }
		if delta.Removed != nil {
			var old struct{ Assets []json.RawMessage }
			if row.AssetData != "" {
				if err := json.Unmarshal([]byte(row.AssetData), &old); err != nil { return err }
			}
			replacements := map[string]json.RawMessage{}
			var added []string
			for _, a := range delta.Assets {
				var item struct{ ID string }
				if json.Unmarshal(a, &item) != nil || item.ID == "" { return errors.New("素材 ID 无效") }
				if replacements[item.ID] == nil { added = append(added, item.ID) }
				replacements[item.ID] = a
			}
			seen := map[string]bool{}
			for _, id := range delta.Removed { seen[id] = true }
			next := make([]json.RawMessage, 0, len(old.Assets)+len(delta.Assets))
			for _, a := range old.Assets {
				var item struct{ ID string }
				if json.Unmarshal(a, &item) != nil || item.ID == "" { return errors.New("素材 ID 无效") }
				if seen[item.ID] { continue }
				seen[item.ID] = true
				if v:=replacements[item.ID]; v!=nil { a=v }
				if edit := delta.Edits[item.ID]; edit != nil {
					var fields map[string]json.RawMessage
					if err := json.Unmarshal(a, &fields); err != nil { return err }
					for _, name := range []string{"title","tags","category","source","updatedAt"} {
						if v := edit[name]; v != nil { fields[name] = v } else if name == "category" { delete(fields, name) }
					}
					var err error
					a, err = json.Marshal(fields)
					if err != nil { return err }
				}
				next = append(next, a)
			}
			fresh := make([]json.RawMessage, 0, len(added))
			for _, id := range added { if !seen[id] { fresh = append(fresh, replacements[id]) } }
			var err error
			raw, err = json.Marshal(map[string]any{"assets": append(fresh, next...)})
			if err != nil { return err }
		}
		if delta.Removed == nil || len(delta.Assets)+len(delta.Removed) > 0 {
			refs["assets:"+owner] = string(raw)
		}
		return tx.Model(&row).Updates(map[string]any{"asset_data": string(raw), "updated_at": at}).Error
	})
	if failed, ok := err.(*missingAssetFiles); ok {
		if delta.ReportMissing { return json.Marshal(map[string]any{"missing": failed.IDs}) }
		return nil, ErrMissingMedia
	}
	return raw, err
}
