package service

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
	"sync"
	"log"

	"github.com/tigerowo/infinite-canvas/model"
	"github.com/tigerowo/infinite-canvas/repository"
)

func canvasProjectFromRaw(userID string, raw json.RawMessage) (model.CanvasProject, error) {
	var metadata struct {
		model.CanvasProjectSummary
		Nodes, Connections []struct{}
	}
	if json.Unmarshal(raw, &metadata) != nil {
		return model.CanvasProject{}, errors.New("画布项目数据无效")
	}

	metadata.ID = strings.TrimSpace(metadata.ID)
	metadata.CreatedAt = strings.TrimSpace(metadata.CreatedAt)
	metadata.UpdatedAt = strings.TrimSpace(metadata.UpdatedAt)
	if metadata.ID == "" || metadata.CreatedAt == "" || metadata.UpdatedAt == "" ||
		metadata.Nodes == nil || metadata.Connections == nil {
		return model.CanvasProject{}, errors.New("画布项目数据无效")
	}

	if err := prepareStoredMedia(&raw); err != nil { return model.CanvasProject{}, err }
	metadata.NodeCount = len(metadata.Nodes)
	metadata.ConnectionCount = len(metadata.Connections)
	return model.CanvasProject{
		UserID: strings.TrimSpace(userID), CanvasProjectSummary: metadata.CanvasProjectSummary, ProjectData: string(raw),
	}, nil
}

func CurrentUserCanvasProjects(ctx context.Context) ([]model.CanvasProjectSummary, error) {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" {
		return nil, errors.New("请先登录")
	}
	return repository.ListUserCanvasProjects(user.ID)
}

func CurrentUserCanvasProject(ctx context.Context, id, cachedAt string) (model.CanvasProject, error) {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" {
		return model.CanvasProject{}, errors.New("请先登录")
	}
	project, err := repository.GetUserCanvasProject(user.ID, strings.TrimSpace(id), cachedAt)
	if err == nil && project.ID == "" {
		err = safeMessageError{message: "画布不存在或已删除"}
	}
	return project, err
}

func RenameCurrentUserCanvasProject(ctx context.Context, id, title, updatedAt string) (map[string]any, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return nil, safeMessageError{message: "画布名称不能为空"}
	}
	project, err := CurrentUserCanvasProject(ctx, id, "")
	if err != nil {
		return nil, err
	}
	previous := project.UpdatedAt
	updatedAt = strings.TrimSpace(updatedAt)
	if updatedAt < previous {
		return nil, safeMessageError{message: "画布已变更，请刷新"}
	}
	var data map[string]json.RawMessage
	if err := json.Unmarshal([]byte(project.ProjectData), &data); err != nil {
		return nil, err
	}
	data["title"], _ = json.Marshal(title)
	data["updatedAt"], _ = json.Marshal(updatedAt)
	data["autoTitlePending"] = json.RawMessage("false")
	raw, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	project.Title, project.UpdatedAt, project.ProjectData = title, updatedAt, string(raw)
	if ok, err := repository.RenameUserCanvasProject(project, previous); err != nil {
		return nil, err
	} else if !ok {
		return nil, safeMessageError{message: "画布已变更，请刷新"}
	}
	return map[string]any{"previous": previous, "updatedAt": updatedAt, "nodeCount": project.NodeCount, "connectionCount": project.ConnectionCount}, nil
}

var historyMu sync.Mutex
var editors = map[string]<-chan struct{}{}

func expireHistory(key string, previous <-chan struct{}) {
	historyMu.Lock()
	defer historyMu.Unlock()
	if editors[key] != previous { return }
	ticket := make(chan struct{})
	editors[key] = ticket
	var expire func()
	expire = func() {
		historyMu.Lock()
		defer historyMu.Unlock()
		if editors[key] != ticket { return }
		if err := repository.UpdateStorageHistory(key); err != nil {
			log.Print(err)
			time.AfterFunc(5*time.Second, expire)
			return
		}
		delete(editors, key)
	}
	time.AfterFunc(time.Minute, expire)
}

func WatchCanvasHistory(ctx context.Context, session string) error {
	u, ok := UserFromContext(ctx)
	if !ok || session == "" || len(session) > 64 { return errors.New("画布会话无效") }
	key := "undo:"+u.ID+":"+session
	historyMu.Lock()
	editors[key] = ctx.Done()
	historyMu.Unlock()
	<-ctx.Done()
	expireHistory(key, ctx.Done())
	return nil
}

func SaveCurrentUserCanvasProject(
	ctx context.Context,
	raw json.RawMessage,
	media *model.CanvasMedia,
) (json.RawMessage, error) {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" {
		return nil, errors.New("请先登录")
	}

	project, err := canvasProjectFromRaw(user.ID, raw)
	if err != nil {
		return nil, err
	}
	if len(media.Session) > 64 { return nil, errors.New("画布会话无效") }
	saved, err := repository.SaveUserCanvasProject(project, media)
	if errors.Is(err, repository.ErrMissingMedia) || errors.Is(err, repository.ErrMediaDeleting) { return nil, safeMessageError{message: err.Error()} }
	if err == nil && media.Watch { expireHistory("undo:"+user.ID+":"+media.Session, nil) }
	if err != nil {
		return nil, err
	}
	if saved.DeletedAt != "" {
		return nil, safeMessageError{message: "画布项目已删除"}
	}
	if media.Ack {
		return json.Marshal(map[string]string{"updatedAt": saved.UpdatedAt})
	}
	return json.RawMessage(saved.ProjectData), nil
}

func SyncCurrentUserCanvasProjects(
	ctx context.Context,
	rawProjects []json.RawMessage,
) ([]model.CanvasProjectSummary, error) {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" {
		return nil, errors.New("请先登录")
	}

	projects := make([]model.CanvasProject, 0, len(rawProjects))
	for _, raw := range rawProjects {
		project, err := canvasProjectFromRaw(user.ID, raw)
		if err != nil {
			return nil, err
		}
		projects = append(projects, project)
	}

	saved, err := repository.SaveUserCanvasProjects(user.ID, projects)
	if errors.Is(err, repository.ErrMissingMedia) || errors.Is(err, repository.ErrMediaDeleting) { return nil, safeMessageError{message:err.Error()} }
	return saved, err
}

func DeleteCurrentUserCanvasProjects(
	ctx context.Context,
	projectIDs []string, media model.CanvasMedia,
) error {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" {
		return errors.New("请先登录")
	}

	if !slices.ContainsFunc(projectIDs, func(id string) bool { return strings.TrimSpace(id) != "" }) {
		return errors.New("画布项目参数无效")
	}
	return repository.SoftDeleteUserCanvasProjects(user.ID, projectIDs, media, time.Now().UTC().Format(time.RFC3339Nano))
}
