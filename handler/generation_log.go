package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/tigerowo/infinite-canvas/model"
	"github.com/tigerowo/infinite-canvas/service"
)

func UserVideoGenerationLogs(w http.ResponseWriter, r *http.Request) {
	getGenerationLogs(w, r, true)
}

func getGenerationLogs(w http.ResponseWriter, r *http.Request, video bool) {
	var logs any
	var err error
	if r.URL.Query().Get("deleted") == "1" {
		logs, err = service.DeletedGenerationLogKeys(r.Context(), video)
	} else if video {
		logs, err = service.CurrentUserVideoGenerationLogs(r.Context())
	} else {
		logs, err = service.CurrentUserImageGenerationLogs(r.Context())
	}
	if err != nil {
		FailError(w, err)
		return
	}
	OK(w, logs)
}

func SaveUserVideoGenerationLogs(w http.ResponseWriter, r *http.Request) {
	saveGenerationLogs(w, r, service.SaveCurrentUserVideoGenerationLogs)
}

func saveGenerationLogs(w http.ResponseWriter, r *http.Request, save func(context.Context, []json.RawMessage) ([]json.RawMessage, error)) {
	var request struct {
		Logs []json.RawMessage `json:"logs"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		Fail(w, "历史记录不能为空")
		return
	}
	logs, err := save(r.Context(), request.Logs)
	if err != nil {
		FailError(w, err)
		return
	}
	OK(w, logs)
}

func DeleteUserVideoGenerationLog(w http.ResponseWriter, r *http.Request, id string) {
	if strings.TrimSpace(id) == "" {
		Fail(w, "删除历史记录参数无效")
		return
	}
	if err := service.DeleteCurrentUserVideoGenerationLog(r.Context(), id); err != nil {
		FailError(w, err)
		return
	}
	OK(w, map[string]bool{"deleted": true})
}

func DeleteUserVideoGenerationLogs(w http.ResponseWriter, r *http.Request) {
	deleteGenerationLogs(w, r, service.DeleteCurrentUserVideoGenerationLogs)
}

func UserImageGenerationLogs(w http.ResponseWriter, r *http.Request) {
	getGenerationLogs(w, r, false)
}

func SaveUserImageGenerationLogs(w http.ResponseWriter, r *http.Request) {
	saveGenerationLogs(w, r, service.SaveCurrentUserImageGenerationLogs)
}

func DeleteUserImageGenerationLog(w http.ResponseWriter, r *http.Request, id string) {
	if strings.TrimSpace(id) == "" {
		Fail(w, "历史记录不存在")
		return
	}
	if err := service.DeleteCurrentUserImageGenerationLog(r.Context(), id); err != nil {
		FailError(w, err)
		return
	}
	OK(w, map[string]bool{"deleted": true})
}

func DeleteUserImageGenerationLogs(w http.ResponseWriter, r *http.Request) {
	deleteGenerationLogs(w, r, service.DeleteCurrentUserImageGenerationLogs)
}

func deleteGenerationLogs(w http.ResponseWriter, r *http.Request, drop func(context.Context, []string, *model.CanvasMedia) error) {
	var request struct {
		IDs []string `json:"ids"`
		Inputs *model.CanvasMedia `json:"inputs"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		Fail(w, "删除历史记录参数无效")
		return
	}
	if len(request.IDs) == 0 {
		OK(w, map[string]bool{"deleted": true})
		return
	}
	if err := drop(r.Context(), request.IDs, request.Inputs); err != nil {
		FailError(w, err)
		return
	}
	OK(w, map[string]bool{"deleted": true})
}
