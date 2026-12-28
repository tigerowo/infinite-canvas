package service

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"sync"
	"log"

	"github.com/tigerowo/infinite-canvas/model"
	"github.com/tigerowo/infinite-canvas/repository"
)

type canvasProjectMetadata struct {
	ID        string `json:"id"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

func canvasProjectFromRaw(
	userID string,
	raw json.RawMessage,
) (model.CanvasProject, error) {
	var metadata canvasProjectMetadata
	if len(raw) == 0 || json.Unmarshal(raw, &metadata) != nil {
		return model.CanvasProject{}, errors.New("画布项目数据无效")
	}

	metadata.ID = strings.TrimSpace(metadata.ID)
	metadata.CreatedAt = strings.TrimSpace(metadata.CreatedAt)
	metadata.UpdatedAt = strings.TrimSpace(metadata.UpdatedAt)
	if metadata.ID == "" || metadata.CreatedAt == "" ||
		metadata.UpdatedAt == "" {
		return model.CanvasProject{}, errors.New("画布项目数据无效")
	}

	if err := prepareStoredMedia(&raw); err != nil { return model.CanvasProject{}, err }
	return model.CanvasProject{
		UserID:      strings.TrimSpace(userID),
		ID:          metadata.ID,
		ProjectData: string(raw),
		CreatedAt:   metadata.CreatedAt,
		UpdatedAt:   metadata.UpdatedAt,
	}, nil
}

func canvasProjectData(
	projects []model.CanvasProject,
) []json.RawMessage {
	result := make([]json.RawMessage, 0, len(projects))
	for _, project := range projects {
		if strings.TrimSpace(project.ProjectData) != "" {
			result = append(
				result,
				json.RawMessage(project.ProjectData),
			)
		}
	}
	return result
}

func CurrentUserCanvasProjects(
	ctx context.Context,
) ([]json.RawMessage, error) {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" {
		return nil, errors.New("请先登录")
	}

	projects, err := repository.ListUserCanvasProjects(user.ID)
	if err != nil {
		return nil, err
	}
	return canvasProjectData(projects), nil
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
) ([]json.RawMessage, error) {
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
	if err != nil {
		return nil, err
	}
	return canvasProjectData(saved), nil
}

func DeleteCurrentUserCanvasProjects(
	ctx context.Context,
	projectIDs []string, media model.CanvasMedia,
) error {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" {
		return errors.New("请先登录")
	}

	for _, projectID := range projectIDs {
		if strings.TrimSpace(projectID) != "" {
			return repository.SoftDeleteUserCanvasProjects(
				user.ID,
				projectIDs, media,
				time.Now().UTC().Format(time.RFC3339Nano),
			)
		}
	}
	return errors.New("画布项目参数无效")
}
