package handler

import (
	"encoding/json"
	"net/http"

	"github.com/tigerowo/infinite-canvas/model"
	"github.com/tigerowo/infinite-canvas/service"
)

func canvasResult(w http.ResponseWriter, data any, err error) {
	if err != nil {
		FailError(w, err)
		return
	}
	OK(w, data)
}

func UserCanvasProjects(w http.ResponseWriter, r *http.Request) {
	projects, err := service.CurrentUserCanvasProjects(r.Context())
	canvasResult(w, projects, err)
}

func UserCanvasProject(w http.ResponseWriter, r *http.Request, id string) {
	project, err := service.CurrentUserCanvasProject(r.Context(), id, r.URL.Query().Get("cachedAt"))
	if err == nil && project.ProjectData == "" {
		OK(w, nil)
		return
	}
	canvasResult(w, json.RawMessage(project.ProjectData), err)
}

func RenameUserCanvasProject(w http.ResponseWriter, r *http.Request, id string) {
	var request struct {
		Title     string `json:"title"`
		UpdatedAt string `json:"updatedAt"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		Fail(w, "画布项目参数无效")
		return
	}
	ack, err := service.RenameCurrentUserCanvasProject(r.Context(), id, request.Title, request.UpdatedAt)
	canvasResult(w, ack, err)
}

func CanvasHistory(w http.ResponseWriter, r *http.Request) {
	canvasResult(w, true, service.WatchCanvasHistory(r.Context(), r.URL.Query().Get("session")))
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

	project, err := service.SaveCurrentUserCanvasProject(r.Context(), request.Data, &request.CanvasMedia)
	if request.Session != "" {
		canvasResult(w, map[string]any{"project": project, "watch": request.Watch}, err)
		return
	}
	canvasResult(w, project, err)
}

func SyncUserCanvasProjects(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Projects []json.RawMessage `json:"projects"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		Fail(w, "画布项目参数无效")
		return
	}

	projects, err := service.SyncCurrentUserCanvasProjects(r.Context(), request.Projects)
	canvasResult(w, projects, err)
}
