package handler

import (
	"encoding/json"
	"net/http"

	"github.com/tigerowo/infinite-canvas/model"
	"github.com/tigerowo/infinite-canvas/service"
)

func UserCanvasProjects(w http.ResponseWriter, r *http.Request) {
	projects, err := service.CurrentUserCanvasProjects(r.Context())
	if err != nil {
		FailError(w, err)
		return
	}
	OK(w, projects)
}

func CanvasHistory(w http.ResponseWriter, r *http.Request) {
	if err := service.WatchCanvasHistory(r.Context(), r.URL.Query().Get("session")); err != nil {
		FailError(w, err)
		return
	}
	OK(w, true)
}

func SaveUserCanvasProject(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Data json.RawMessage `json:"data"`
		model.CanvasMedia
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil ||
		len(request.Data) == 0 {
		Fail(w, "数据内容不能为空")
		return
	}

	project, err := service.SaveCurrentUserCanvasProject(
		r.Context(),
		request.Data,
		&request.CanvasMedia,
	)
	if err != nil {
		FailError(w, err)
		return
	}
	if request.Session != "" {
		OK(w, map[string]any{"project": project, "watch": request.Watch})
		return
	}
	OK(w, project)
}

func SyncUserCanvasProjects(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Projects []json.RawMessage `json:"projects"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		Fail(w, "画布项目参数无效")
		return
	}

	projects, err := service.SyncCurrentUserCanvasProjects(
		r.Context(),
		request.Projects,
	)
	if err != nil {
		FailError(w, err)
		return
	}
	OK(w, projects)
}
