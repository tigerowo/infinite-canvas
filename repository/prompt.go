package repository

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/tigerowo/infinite-canvas/model"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// PromptCategories 返回内置与自定义合并后的提示词分类列表。
func PromptCategories() []model.PromptCategory {
	var cfg model.PromptSourcesConfig
	if db, err := DB(); err == nil {
		cfg, _ = loadPromptSourcesConfig(db)
	}
	result := make([]model.PromptCategory, 0, len(promptCategories)+len(cfg.CustomSources))
	for _, item := range promptCategories {
		item.BuiltIn = true
		item.Enabled = !slices.Contains(cfg.DisabledBuiltIn, item.Category)
		result = append(result, item)
	}
	for _, item := range cfg.CustomSources {
		item.BuiltIn = false
		item.Remote = strings.TrimSpace(item.SourceURL) != ""
		result = append(result, item)
	}
	return result
}

// IsBuiltInPromptCategory 判断分类编码是否为内置分类。
func IsBuiltInPromptCategory(category string) bool {
	return slices.ContainsFunc(promptCategories, func(item model.PromptCategory) bool { return item.Category == category })
}

// PromptCategoryByCode 根据分类编码查找提示词分类。
func PromptCategoryByCode(category string) (model.PromptCategory, bool) {
	for _, item := range PromptCategories() {
		if item.Category == category {
			return item, true
		}
	}
	return model.PromptCategory{}, false
}

// ListPromptCategories 返回全部提示词分类。
func ListPromptCategories() ([]model.PromptCategory, error) {
	return PromptCategories(), nil
}

// SavePromptCategory 保存提示词来源配置（内置源仅更新开关，自定义源区分新增与编辑）。
func SavePromptCategory(item model.PromptCategory, isNew bool) ([]model.PromptCategory, error) {
	db, err := DB()
	if err != nil {
		return nil, err
	}
	cfg, err := loadPromptSourcesConfig(db)
	if err != nil {
		return nil, err
	}
	if IsBuiltInPromptCategory(item.Category) {
		cfg.DisabledBuiltIn = slices.DeleteFunc(cfg.DisabledBuiltIn, func(code string) bool { return code == item.Category })
		if !item.Enabled {
			cfg.DisabledBuiltIn = append(cfg.DisabledBuiltIn, item.Category)
		}
	} else {
		item.BuiltIn = false
		item.Remote = strings.TrimSpace(item.SourceURL) != ""
		idx := slices.IndexFunc(cfg.CustomSources, func(c model.PromptCategory) bool { return c.Category == item.Category })
		if isNew {
			if idx >= 0 {
				return nil, errors.New("分类编码已存在")
			}
			cfg.CustomSources = append(cfg.CustomSources, item)
		} else {
			if idx < 0 {
				return nil, errors.New("提示词源不存在")
			}
			cfg.CustomSources[idx] = item
		}
	}
	if err := savePromptSourcesConfig(db, cfg); err != nil {
		return nil, err
	}
	return PromptCategories(), nil
}

// DeletePromptCategory 删除自定义提示词源及其下属提示词。
func DeletePromptCategory(category string) ([]model.PromptCategory, error) {
	db, err := DB()
	if err != nil {
		return nil, err
	}
	cfg, err := loadPromptSourcesConfig(db)
	if err != nil {
		return nil, err
	}
	before := len(cfg.CustomSources)
	cfg.CustomSources = slices.DeleteFunc(cfg.CustomSources, func(item model.PromptCategory) bool { return item.Category == category })
	if len(cfg.CustomSources) == before {
		return PromptCategories(), nil
	}
	if err := db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("category = ?", category).Delete(&model.Prompt{}).Error; err != nil {
			return err
		}
		return savePromptSourcesConfig(tx, cfg)
	}); err != nil {
		return nil, err
	}
	return PromptCategories(), nil
}

func loadPromptSourcesConfig(db *gorm.DB) (model.PromptSourcesConfig, error) {
	var rows []model.Setting
	if err := db.Where(map[string]any{"key": model.SettingKeyPromptSources}).Limit(1).Find(&rows).Error; err != nil {
		return model.PromptSourcesConfig{}, err
	}
	var cfg model.PromptSourcesConfig
	if len(rows) > 0 {
		_ = json.Unmarshal(rows[0].Value, &cfg)
	}
	return cfg, nil
}

func savePromptSourcesConfig(db *gorm.DB, cfg model.PromptSourcesConfig) error {
	raw, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	now := time.Now().Format(time.RFC3339)
	item := model.Setting{Key: model.SettingKeyPromptSources, Value: raw, CreatedAt: now, UpdatedAt: now}
	return db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "key"}},
		DoUpdates: clause.AssignmentColumns([]string{"value", "updated_at"}),
	}).Create(&item).Error
}

// ListPrompts 按查询条件返回提示词分页列表。
func ListPrompts(q model.Query, categories []model.PromptCategory) ([]model.Prompt, int64, error) {
	db, err := DB()
	if err != nil {
		return nil, 0, err
	}
	q.Normalize()
	tx := applyPromptFilters(db.Model(&model.Prompt{}), q, categories)

	var total int64
	if err := tx.Count(&total).Error; err != nil {
		return nil, 0, err
	}

	var items []model.Prompt
	if err := tx.Order("updated_at desc, id asc").Offset(q.Offset()).Limit(q.PageSize).Find(&items).Error; err != nil {
		return nil, 0, err
	}
	githubURLs := map[string]string{}
	for _, item := range categories {
		githubURLs[item.Category] = item.GithubURL
	}
	for i := range items {
		items[i].GithubURL = githubURLs[items[i].Category]
	}
	return items, total, nil
}

// ListPromptTags 返回当前提示词查询条件下的全部标签。
func ListPromptTags(q model.Query, categories []model.PromptCategory) ([]string, error) {
	db, err := DB()
	if err != nil {
		return nil, err
	}
	q.Normalize()
	q.Tags = nil
	tx := applyPromptFilters(db.Model(&model.Prompt{}), q, categories)

	var items []model.Prompt
	if err := tx.Select("tags").Find(&items).Error; err != nil {
		return nil, err
	}
	return promptTagsFromItems(items), nil
}

// SavePrompt 保存提示词，并在更新时保留原创建时间。
func SavePrompt(item model.Prompt) (model.Prompt, error) {
	db, err := DB()
	if err != nil {
		return item, err
	}
	if saved, ok, err := findPrompt(db, item.ID); err != nil {
		return item, err
	} else if ok && item.CreatedAt == "" {
		item.CreatedAt = saved.CreatedAt
	}
	item.GithubURL = ""
	return item, db.Save(&item).Error
}

// DeletePrompt 删除指定提示词。
func DeletePrompt(id string) error {
	db, err := DB()
	if err != nil {
		return err
	}
	return db.Delete(&model.Prompt{}, "id = ?", id).Error
}

// DeletePrompts 批量删除提示词。
func DeletePrompts(ids []string) error {
	db, err := DB()
	if err != nil {
		return err
	}
	return db.Delete(&model.Prompt{}, "id IN ?", ids).Error
}

// ReplacePromptCategory 用远程同步结果替换整个提示词分类。
func ReplacePromptCategory(category model.PromptCategory, items []model.Prompt) error {
	db, err := DB()
	if err != nil {
		return err
	}
	return db.Transaction(func(tx *gorm.DB) error {
		var prevTimes map[string][2]string
		if strings.TrimSpace(category.SourceURL) != "" {
			var old []model.Prompt
			if err := tx.Select("id", "created_at", "updated_at").Where("category = ?", category.Category).Find(&old).Error; err != nil {
				return err
			}
			prevTimes = make(map[string][2]string, len(old))
			for _, item := range old {
				prevTimes[item.ID] = [2]string{item.CreatedAt, item.UpdatedAt}
			}
		}
		if err := tx.Where("category = ?", category.Category).Delete(&model.Prompt{}).Error; err != nil {
			return err
		}
		if len(items) == 0 {
			return nil
		}
		now := time.Now().Format(time.RFC3339)
		for i := range items {
			items[i].Category = category.Category
			items[i].GithubURL = ""
			if prevTimes != nil && items[i].CreatedAt == "" && items[i].UpdatedAt == "" {
				if prev, ok := prevTimes[items[i].ID]; ok && (prev[0] != "" || prev[1] != "") {
					items[i].CreatedAt, items[i].UpdatedAt = prev[0], prev[1]
				} else {
					items[i].CreatedAt, items[i].UpdatedAt = now, now
				}
			}
		}
		return tx.Create(&items).Error
	})
}

// applyPromptFilters 应用提示词列表的搜索条件。
func applyPromptFilters(tx *gorm.DB, q model.Query, categories []model.PromptCategory) *gorm.DB {
	if q.Keyword != "" {
		like := "%" + q.Keyword + "%"
		tx = tx.Where("title LIKE ? OR prompt LIKE ?", like, like)
	}
	if !q.IncludeDisabled {
		enabled := []string{}
		for _, item := range categories {
			if item.Enabled {
				enabled = append(enabled, item.Category)
			}
		}
		if len(enabled) == 0 {
			return tx.Where("1 = 0")
		}
		tx = tx.Where("category IN ?", enabled)
	}
	if len(q.Exclude) > 0 {
		tx = tx.Where("category NOT IN ?", q.Exclude)
	}
	if isActivePromptOption(q.Category) {
		tx = tx.Where("category = ?", q.Category)
	}
	return applyPromptTagsFilter(tx, q.Tags)
}

// findPrompt 根据 ID 查询提示词。
func findPrompt(db *gorm.DB, id string) (model.Prompt, bool, error) {
	item := model.Prompt{}
	err := db.Where("id = ?", id).First(&item).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return model.Prompt{}, false, nil
	}
	return item, err == nil, err
}

// applyPromptTagsFilter 应用 JSON 标签条件。
func applyPromptTagsFilter(tx *gorm.DB, tags []string) *gorm.DB {
	if len(tags) == 0 {
		return tx
	}
	condition := tx.Session(&gorm.Session{NewDB: true})
	for _, tag := range tags {
		condition = condition.Or(promptJSONTagsContains(tx), tag)
	}
	return tx.Where(condition)
}

func promptTagsFromItems(items []model.Prompt) []string {
	seen := map[string]bool{}
	tags := []string{}
	for _, item := range items {
		for _, tag := range item.Tags {
			if tag != "" && !seen[tag] {
				seen[tag] = true
				tags = append(tags, tag)
			}
		}
	}
	return tags
}

// promptJSONTagsContains 返回提示词 tags 的 JSON 包含条件。
func promptJSONTagsContains(tx *gorm.DB) string {
	switch tx.Dialector.Name() {
	case "mysql":
		return "JSON_CONTAINS(tags, JSON_QUOTE(?))"
	case "postgres":
		return "jsonb_exists(tags::jsonb, ?)"
	default:
		return "EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)"
	}
}

// isActivePromptOption 判断提示词筛选项有效状态。
func isActivePromptOption(value string) bool {
	return value != "" && value != "全部" && value != "all"
}
