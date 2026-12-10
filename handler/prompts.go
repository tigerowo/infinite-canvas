package handler

import (
	"net/http"

	"github.com/tigerowo/infinite-canvas/model"
	"github.com/tigerowo/infinite-canvas/service"
)

func Prompts(w http.ResponseWriter, r *http.Request) {
	result, err := service.ListPrompts(parseQuery(r))
	if err != nil {
		FailError(w, err)
		return
	}
	OK(w, result)
}

func PromptCategories(w http.ResponseWriter, r *http.Request) {
	items := []model.PromptCategory{}
	for _, item := range service.ListPromptCategories() {
		if !item.Enabled {
			continue
		}
		item.SourceURL, item.FieldMap = "", nil
		items = append(items, item)
	}
	OK(w, items)
}
