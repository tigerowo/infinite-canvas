package handler

import (
	"encoding/json"
	"log"
	"net/http"

	"github.com/tigerowo/infinite-canvas/model"
	"github.com/tigerowo/infinite-canvas/service"
)

type adminSyncRequest struct {
	Category string `json:"category"`
}

type adminBatchDeleteRequest struct {
	IDs []string `json:"ids"`
}

type adminSavePromptCategoryRequest struct {
	model.PromptCategory
	IsNew bool `json:"isNew"`
}

func AdminPromptCategories(w http.ResponseWriter, r *http.Request) {
	OK(w, service.ListPromptCategories())
}

func AdminSavePromptCategory(w http.ResponseWriter, r *http.Request) {
	var req adminSavePromptCategoryRequest
	_ = json.NewDecoder(r.Body).Decode(&req)
	categories, err := service.SavePromptCategory(req.PromptCategory, req.IsNew)
	if err != nil {
		FailError(w, err)
		return
	}
	OK(w, categories)
}

func AdminDeletePromptCategory(w http.ResponseWriter, r *http.Request, category string) {
	categories, err := service.DeletePromptCategory(category)
	if err != nil {
		FailError(w, err)
		return
	}
	OK(w, categories)
}

func AdminSyncAllPromptCategories(w http.ResponseWriter, r *http.Request) {
	service.SyncRemotePromptCategories()
	OK(w, service.ListPromptCategories())
}

func AdminPrompts(w http.ResponseWriter, r *http.Request) {
	q := parseQuery(r)
	q.IncludeDisabled = true
	result, err := service.ListPrompts(q)
	if err != nil {
		FailError(w, err)
		return
	}
	OK(w, result)
}

func AdminSavePrompt(w http.ResponseWriter, r *http.Request) {
	var item model.Prompt
	_ = json.NewDecoder(r.Body).Decode(&item)
	result, err := service.SavePrompt(item)
	if err != nil {
		FailError(w, err)
		return
	}
	OK(w, result)
}

func AdminDeletePrompt(w http.ResponseWriter, r *http.Request, id string) {
	if err := service.DeletePrompt(id); err != nil {
		FailError(w, err)
		return
	}
	OK(w, true)
}

func AdminDeletePrompts(w http.ResponseWriter, r *http.Request) {
	var request adminBatchDeleteRequest
	_ = json.NewDecoder(r.Body).Decode(&request)
	if err := service.DeletePrompts(request.IDs); err != nil {
		FailError(w, err)
		return
	}
	OK(w, true)
}

func AdminSyncPromptCategories(w http.ResponseWriter, r *http.Request) {
	var request adminSyncRequest
	_ = json.NewDecoder(r.Body).Decode(&request)
	log.Printf("sync prompt category start category=%s", request.Category)
	categories, err := service.SyncPromptCategory(request.Category)
	if err != nil {
		log.Printf("sync prompt category failed category=%s err=%v", request.Category, err)
		FailError(w, err)
		return
	}
	log.Printf("sync prompt category done category=%s", request.Category)
	OK(w, categories)
}
