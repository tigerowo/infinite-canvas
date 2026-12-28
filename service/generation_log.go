package service

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/tigerowo/infinite-canvas/model"
	"github.com/tigerowo/infinite-canvas/repository"
)

const generationLogLimit = 1000

var inlineMedia = regexp.MustCompile(`(?i)data:[^,\s"]+;base64,[a-z0-9+/]+={0,2}`)
var mediaPrefix = regexp.MustCompile(`(?i)^data:[^,\s"]+;base64$`)
var mediaJSON = regexp.MustCompile(`\{|\[\s*[\[{"]`)

func ValidMediaBase64(s string) bool {
	enc := base64.RawStdEncoding
	if strings.HasSuffix(s, "=") { enc = base64.StdEncoding }
	b, err := enc.DecodeString(s)
	return err == nil && len(b) != 0
}

func RedactInlineMedia(s string) string {
	if !strings.Contains(s, ";") { return s }
	if head, body, ok := strings.Cut(s, ","); ok && mediaPrefix.MatchString(head) && ValidMediaBase64(body) {
		return fmt.Sprintf("[redacted media/string len=%d]", len(s))
	}
	return inlineMedia.ReplaceAllStringFunc(s, func(m string) string {
		_, body, _ := strings.Cut(m, ",")
		if !ValidMediaBase64(body) { return m }
		return fmt.Sprintf("[redacted media/string len=%d]", len(m))
	})
}

// 摘要可脱敏，原件未转存时拒写。正文、提示词、脚本不作媒体解析。
func prepareStoredMedia(raw *json.RawMessage) error {
	if !bytes.Contains(*raw, []byte(";")) && !bytes.Contains(*raw, []byte(`\u00`)) && !bytes.Contains(*raw, []byte("inlineData")) { return nil }
	var root any
	dec := json.NewDecoder(bytes.NewReader(*raw))
	dec.UseNumber()
	if err := dec.Decode(&root); err != nil { return err }
	state := mediaScan{}
	state.visit(root, "", false)
	if state.blocked { return safeMessageError{message: "媒体未转存，请先保存原件"} }
	if !state.changed { return nil }
	b, err := json.Marshal(root)
	if err == nil { *raw = b }
	return err
}

type mediaScan struct{ blocked, changed, request, frames bool }

func RedactRequestMedia(value any, frames bool) any {
	state := mediaScan{request: true, frames: frames}
	return state.visit(value, "", true)
}

func (s *mediaScan) visit(value any, field string, summary bool) any {
	switch v := value.(type) {
	case map[string]any:
		if data, ok := v["data"].(string); field == "inlineData" && summary && (!s.request || s.frames) && ok && ValidMediaBase64(data) {
			v["data"], s.changed = "[redacted]", true
			if s.request { v["data"] = fmt.Sprintf("[redacted media/string len=%d]", len(data)) }
		}
		for k, child := range v {
			if text, ok := child.(string); s.request && ok && len(text) > 2048 && looksLikeLogBase64(text[:200]) {
				v[k] = fmt.Sprintf("[redacted media/string len=%d]", len(text))
				continue
			}
			if !s.request && k == "metadata" && v["type"] == "text" { continue }
			switch k {
			case "text", "title", "prompt", "negativePrompt", "channelTranslations":
				if !s.request { continue }
			case "task", "request_body", "error", "errors", "errorDetail", "errorDetails", "error_detail", "videoTaskTranslation", "translationSnapshot", "thumbnails":
				v[k] = s.visit(child, k, true)
				continue
			case "content":
				if !summary && field != "metadata" && field != "videoEdit" && field != "mediaSize" { continue }
			}
			v[k] = s.visit(child, k, summary)
		}
	case []any:
		for i, item := range v { v[i] = s.visit(item, field, summary) }
	case string:
		if !summary {
			switch field {
			case "content", "url", "urls", "dataUrl", "coverUrl", "imageUrl", "imageUrls", "videoUrl", "audioUrl", "image_url", "image_urls", "video_url", "audio_url", "references", "firstFrame", "lastFrame", "videoReferences", "audioReferences":
				s.blocked = s.blocked || RedactInlineMedia(v) != v
			}
			return v
		}
		if !s.request && (strings.Contains(v, "inlineData") || strings.Contains(v, `\/`)) {
			var out strings.Builder
			for pos := mediaJSON.FindStringIndex(v); pos != nil; pos = mediaJSON.FindStringIndex(v) {
				out.WriteString(v[:pos[0]])
				v = v[pos[0]:]
				var nested any
				dec := json.NewDecoder(strings.NewReader(v))
				dec.UseNumber()
				if dec.Decode(&nested) != nil {
					out.WriteByte(v[0])
					v = v[1:]
					continue
				}
				b, _ := json.Marshal(s.visit(nested, field, true))
				out.Write(b)
				v = v[dec.InputOffset():]
			}
			v = out.String() + v
		}
		clean := RedactInlineMedia(v)
		s.changed = s.changed || clean != v
		return clean
	}
	return value
}

func CurrentUserVideoGenerationLogs(ctx context.Context) ([]json.RawMessage, error) {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" {
		return nil, errors.New("请先登录")
	}
	cleanupGenerationLogs()
	logs, err := repository.ListVideoGenerationLogs(user.ID, generationLogLimit)
	if err != nil {
		return nil, err
	}
	return videoGenerationPayloads(logs), nil
}

func DeletedGenerationLogKeys(ctx context.Context, video bool) ([]string, error) {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" { return nil, errors.New("请先登录") }
	if video { return repository.DeletedGenerationLogKeys(user.ID, &model.VideoGenerationLog{}) }
	return repository.DeletedGenerationLogKeys(user.ID, &model.ImageGenerationLog{})
}

func SaveCurrentUserVideoGenerationLogs(ctx context.Context, raws []json.RawMessage) ([]json.RawMessage, error) {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" { return nil, errors.New("请先登录") }
	cleanupGenerationLogs()
	return saveGenerationLogs(user.ID, raws, videoGenerationLogFromPayload, repository.UpsertVideoGenerationLogs)
}

func DeleteCurrentUserVideoGenerationLog(ctx context.Context, id string) error {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" {
		return errors.New("请先登录")
	}
	cleanupGenerationLogs()
	return repository.SoftDeleteVideoGenerationLog(user.ID, strings.TrimSpace(id), now())
}

func DeleteCurrentUserVideoGenerationLogs(ctx context.Context, ids []string, inputs *model.CanvasMedia) error {
	return deleteStudioLogs(ctx, ids, inputs, repository.SoftDeleteVideoGenerationLogs)
}

func CurrentUserImageGenerationLogs(ctx context.Context) ([]json.RawMessage, error) {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" {
		return nil, errors.New("请先登录")
	}
	cleanupGenerationLogs()
	if err := migrateUserImageGenerationLogs(user.ID); err != nil {
		return nil, err
	}
	logs, err := repository.ListImageGenerationLogs(user.ID, generationLogLimit)
	if err != nil {
		return nil, err
	}
	return imageGenerationPayloads(logs), nil
}

func SaveCurrentUserImageGenerationLogs(ctx context.Context, raws []json.RawMessage) ([]json.RawMessage, error) {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" { return nil, errors.New("请先登录") }
	cleanupGenerationLogs()
	return saveGenerationLogs(user.ID, raws, imageGenerationLogFromPayload, repository.UpsertImageGenerationLogs)
}

func DeleteCurrentUserImageGenerationLog(ctx context.Context, id string) error {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" {
		return errors.New("请先登录")
	}
	cleanupGenerationLogs()
	return repository.SoftDeleteImageGenerationLog(user.ID, strings.TrimSpace(id), now())
}

func DeleteCurrentUserImageGenerationLogs(ctx context.Context, ids []string, inputs *model.CanvasMedia) error {
	return deleteStudioLogs(ctx, ids, inputs, repository.SoftDeleteImageGenerationLogs)
}

func deleteStudioLogs(ctx context.Context, ids []string, inputs *model.CanvasMedia, drop func(string, []string, string, *model.CanvasMedia) error) error {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" { return errors.New("请先登录") }
	cleanupGenerationLogs()
	if inputs == nil { return drop(user.ID, ids, now(), nil) }
	if !strings.HasPrefix(inputs.Session, "studio-") || len(inputs.Session)>64 || len(inputs.Held)==0 { return errors.New("创作台会话无效") }
	inputs.Studio, inputs.Removed, inputs.Keep = true, nil, nil
	if err := drop(user.ID, ids, now(), inputs); err != nil { return err }
	if inputs.Watch { expireHistory("undo:"+user.ID+":"+inputs.Session, nil) }
	return nil
}

func videoGenerationPayloads(logs []model.VideoGenerationLog) []json.RawMessage {
	result := make([]json.RawMessage, 0, len(logs))
	for _, log := range logs {
		if strings.TrimSpace(log.PayloadJSON) != "" {
			result = append(result, json.RawMessage(log.PayloadJSON))
		}
	}
	return result
}

func imageGenerationPayloads(logs []model.ImageGenerationLog) []json.RawMessage {
	result := make([]json.RawMessage, 0, len(logs))
	for _, log := range logs {
		if strings.TrimSpace(log.PayloadJSON) != "" {
			result = append(result, json.RawMessage(log.PayloadJSON))
		}
	}
	return result
}

func saveGenerationLogs[T any](userID string, raws []json.RawMessage, parse func(json.RawMessage, map[string]any) T, save func(string, []T) error) ([]json.RawMessage, error) {
	logs := make([]T, 0, len(raws))
	result := make([]json.RawMessage, 0, len(raws))
	for _, raw := range raws {
		if err := prepareStoredMedia(&raw); err != nil { return nil, err }
		record := parseGenerationLogRecord(raw)
		if generationLogString(record["id"]) == "" { continue }
		logs = append(logs, parse(raw, record))
		result = append(result, raw)
	}
	if err := save(userID, logs); err != nil { return nil, err }
	return result, nil
}

func videoGenerationLogFromPayload(raw json.RawMessage, record map[string]any) model.VideoGenerationLog {
	task := generationLogRecord(record["task"])
	video := generationLogRecord(record["video"])
	current := now()
	createdAt := generationLogCreatedAt(record)
	if createdAt == "" {
		createdAt = current
	}
	return model.VideoGenerationLog{
		ID:          generationLogString(record["id"]),
		TaskID:      firstGenerationLogValue(generationLogString(task["id"]), generationLogString(task["task_id"]), generationLogString(record["taskId"])),
		VideoID:     firstGenerationLogValue(generationLogString(task["video_id"]), generationLogString(video["id"]), generationLogString(record["videoId"])),
		Status:      generationLogString(record["status"]),
		PayloadJSON: string(raw),
		CreatedAt:   createdAt,
		UpdatedAt:   current,
		DeletedAt:   "",
	}
}

func imageGenerationLogFromPayload(raw json.RawMessage, record map[string]any) model.ImageGenerationLog {
	task := generationLogRecord(record["task"])
	image := firstGenerationLogRecord(record["image"], record["result"], record["output"])
	current := now()
	createdAt := generationLogCreatedAt(record)
	if createdAt == "" {
		createdAt = current
	}
	return model.ImageGenerationLog{
		ID:          generationLogString(record["id"]),
		TaskID:      firstGenerationLogValue(generationLogString(task["id"]), generationLogString(task["task_id"]), generationLogString(record["taskId"])),
		ImageID:     firstGenerationLogValue(generationLogString(image["id"]), generationLogString(image["storageKey"]), generationLogString(image["url"]), generationLogString(record["imageId"])),
		Status:      generationLogString(record["status"]),
		PayloadJSON: string(raw),
		CreatedAt:   createdAt,
		UpdatedAt:   current,
		DeletedAt:   "",
	}
}

func parseGenerationLogRecord(raw json.RawMessage) map[string]any {
	var record map[string]any
	if err := json.Unmarshal(raw, &record); err != nil {
		return map[string]any{}
	}
	return record
}

func generationLogRecord(value any) map[string]any {
	if record, ok := value.(map[string]any); ok {
		return record
	}
	return map[string]any{}
}

func firstGenerationLogRecord(values ...any) map[string]any {
	for _, value := range values {
		record := generationLogRecord(value)
		if len(record) > 0 {
			return record
		}
	}
	return map[string]any{}
}

func generationLogString(value any) string {
	switch item := value.(type) {
	case string:
		return strings.TrimSpace(item)
	case float64:
		if item == float64(int64(item)) {
			return strconv.FormatInt(int64(item), 10)
		}
		return fmt.Sprintf("%v", item)
	case bool:
		return strconv.FormatBool(item)
	default:
		return ""
	}
}

func generationLogCreatedAt(record map[string]any) string {
	for _, key := range []string{"createdAt", "created_at", "time"} {
		value := generationLogString(record[key])
		if value != "" {
			return value
		}
	}
	return ""
}

func firstGenerationLogValue(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

func cleanupGenerationLogs() {
	before := time.Now().Add(-7 * 24 * time.Hour).Format(time.RFC3339)
	_ = repository.CleanupDeletedVideoGenerationLogs(before)
	_ = repository.CleanupDeletedImageGenerationLogs(before)
}

func migrateUserImageGenerationLogs(userID string) error {
	config, found, err := repository.GetUserConfig(userID)
	if err != nil || !found || strings.TrimSpace(config.ImageHistory) == "" {
		return err
	}
	var legacy struct {
		Logs []json.RawMessage `json:"logs"`
	}
	if err := json.Unmarshal([]byte(config.ImageHistory), &legacy); err != nil || len(legacy.Logs) == 0 {
		config.ImageHistory = ""
		_, saveErr := repository.SaveUserConfig(config)
		return saveErr
	}
	if _, err := saveGenerationLogs(userID, legacy.Logs, imageGenerationLogFromPayload, repository.UpsertImageGenerationLogs); err != nil {
		return err
	}
	config.ImageHistory = ""
	_, err = repository.SaveUserConfig(config)
	return err
}

