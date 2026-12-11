package service

import (
	"slices"
	"strings"
	"time"

	"github.com/tigerowo/infinite-canvas/model"
	"github.com/tigerowo/infinite-canvas/repository"
)

func ListPrompts(q model.Query) (model.PromptList, error) {
	categories := ListPromptCategories()
	items, total, err := repository.ListPrompts(q, categories)
	if err != nil {
		return model.PromptList{}, err
	}
	tags := []string{}
	if !q.SkipTags {
		tags, err = repository.ListPromptTags(q, categories)
		if err != nil {
			return model.PromptList{}, err
		}
	}
	return model.PromptList{Items: items, Tags: tags, Categories: visiblePromptCategoryCodes(categories, q), Total: int(total)}, nil
}

func ListPromptCategories() []model.PromptCategory {
	categories, _ := repository.ListPromptCategories()
	return categories
}

func SavePromptCategory(item model.PromptCategory, isNew bool) ([]model.PromptCategory, error) {
	item.Category = strings.TrimSpace(item.Category)
	item.Name = strings.TrimSpace(item.Name)
	item.Description = strings.TrimSpace(item.Description)
	item.GithubURL = strings.TrimSpace(item.GithubURL)
	item.SourceURL = strings.TrimSpace(item.SourceURL)
	if item.Category == "" {
		return nil, safeMessageError{message: "请输入分类编码"}
	}
	if repository.IsBuiltInPromptCategory(item.Category) {
		if isNew {
			return nil, safeMessageError{message: "分类编码与内置来源冲突"}
		}
		return repository.SavePromptCategory(item, false)
	}
	if item.Name == "" {
		return nil, safeMessageError{message: "请输入来源名称"}
	}
	if strings.ContainsAny(item.Category, " \t\r\n/?#%\\") || item.Category == "全部" || strings.EqualFold(item.Category, "all") {
		return nil, safeMessageError{message: "分类编码不能包含空白或特殊符号（/?#%\\），且不能为「全部」或「all」"}
	}
	if !item.Remote {
		item.SourceURL, item.GithubURL, item.FieldMap = "", "", nil
	} else if !strings.HasPrefix(item.SourceURL, "http://") && !strings.HasPrefix(item.SourceURL, "https://") {
		return nil, safeMessageError{message: "JSON 地址必须以 http:// 或 https:// 开头"}
	} else if len(item.FieldMap) > 0 {
		cleaned := map[string]string{}
		for k, v := range item.FieldMap {
			if v = strings.TrimSpace(v); v != "" {
				cleaned[k] = v
			}
		}
		item.FieldMap = cleaned
	}
	_, exists := repository.PromptCategoryByCode(item.Category)
	if isNew && exists {
		return nil, safeMessageError{message: "分类编码已存在"}
	}
	if !isNew && !exists {
		return nil, safeMessageError{message: "提示词源不存在"}
	}
	return repository.SavePromptCategory(item, isNew)
}

func DeletePromptCategory(category string) ([]model.PromptCategory, error) {
	category = strings.TrimSpace(category)
	if category == "" {
		return nil, safeMessageError{message: "分类编码不能为空"}
	}
	if repository.IsBuiltInPromptCategory(category) {
		return nil, safeMessageError{message: "内置提示词源不可删除"}
	}
	return repository.DeletePromptCategory(category)
}

func SavePrompt(item model.Prompt) (model.Prompt, error) {
	now := time.Now().Format(time.RFC3339)
	if item.Category == "" {
		item.Category = repository.PromptCategories()[0].Category
	}
	if item.ID == "" {
		item.ID = newID(item.Category)
		item.CreatedAt = now
	}
	item.UpdatedAt = now
	category, ok := repository.PromptCategoryByCode(item.Category)
	if !ok {
		category = repository.PromptCategories()[0]
		item.Category = category.Category
	}
	item.GithubURL = ""
	return repository.SavePrompt(item)
}

func DeletePrompt(id string) error {
	return repository.DeletePrompt(id)
}

func DeletePrompts(ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	return repository.DeletePrompts(ids)
}

func visiblePromptCategoryCodes(items []model.PromptCategory, q model.Query) []string {
	codes := []string{}
	for _, item := range items {
		if item.Category == "" || (!q.IncludeDisabled && !item.Enabled) || slices.Contains(q.Exclude, item.Category) {
			continue
		}
		codes = append(codes, item.Category)
	}
	return codes
}
