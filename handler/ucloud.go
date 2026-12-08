package handler

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/tigerowo/infinite-canvas/model"
	"github.com/tigerowo/infinite-canvas/service"
)

var ucloudAIProtocol = aiProtocolAdapter{
	id: service.ModelChannelProtocolUCloud,
	path: func(channel model.ModelChannel, _ string, path string) (string, bool) {
		if !service.IsUCloudChannel(channel) {
			return path, false
		}
		switch path {
		case "/images/generations", "/images/edits":
			return "/image/v1/tasks", true
		case "/videos":
			return "/minimax/v2/video_generation", true
		case "/audio/speech":
			return "/audio/v1/speech/jobs", true
		}
		if strings.HasPrefix(path, "/tts/voices") {
			kind := "preset"
			if parsed, err := url.Parse(path); err == nil && parsed.Query().Get("kind") == "custom" {
				kind = "custom"
			}
			return "/audio/v1/voices?kind=" + kind, true
		}
		if strings.HasPrefix(path, "/videos/") && !strings.HasSuffix(path, "/content") {
			id := strings.TrimPrefix(path, "/videos/")
			if id != "" && !strings.Contains(id, "/") {
				return "/minimax/v2/query/video_generation/" + url.PathEscape(id), true
			}
		}
		return path, true
	},
	copyResponse: func(w http.ResponseWriter, response *http.Response, request *http.Request, channel model.ModelChannel, logContext aiLogContext, onFailure func()) bool {
		if !service.IsUCloudChannel(channel) || (logContext.Endpoint != "/images/generations" && logContext.Endpoint != "/images/edits" && logContext.Endpoint != "/audio/speech") {
			return false
		}
		payload, err := io.ReadAll(io.LimitReader(response.Body, 512*1024))
		message := service.UCloudError(payload)
		var created struct {
			TaskID string `json:"task_id"`
		}
		var urls []string
		isAudio := logContext.Endpoint == "/audio/speech"
		if err != nil {
			message = err.Error()
		} else if message == "" {
			if json.Unmarshal(payload, &created) != nil || created.TaskID == "" {
				message = "UCloud 未返回任务 ID"
			} else {
				pollPath := "/image/v1/tasks/"
				if isAudio {
					pollPath = "/audio/v1/speech/jobs/"
				}
				pollURL := service.BuildModelChannelURL(channel, pollPath+url.PathEscape(created.TaskID))
				urls, message = pollAsyncImageTask(request, channel, pollURL, readUCloudImageResult, "UCloud")
			}
		}
		if !isAudio {
			writeAsyncImagesResponse(w, response.StatusCode, urls, message, logContext, onFailure)
			return true
		}
		if message != "" || len(urls) == 0 {
			if onFailure != nil {
				onFailure()
			}
			saveAIProxyLog(logContext, response.StatusCode, string(payload), firstNonEmpty(message, "UCloud 未返回音频地址"))
			Fail(w, firstNonEmpty(message, "UCloud 未返回音频地址"))
			return true
		}
		encoded, _ := json.Marshal(map[string]string{"provider": service.ModelChannelProtocolUCloud, "audio_url": urls[0], "mime_type": "audio/wav"})
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(encoded)
		saveAIProxyLog(logContext, response.StatusCode, string(encoded), "")
		return true
	},
	videoResponse: func(payload []byte, _ *http.Request, channel model.ModelChannel, _ string, status bool) ([]byte, bool) {
		if !status || !service.IsUCloudChannel(channel) {
			return nil, false
		}
		transformed, ok := transformMiniMaxVideoTaskResponse(payload)
		if !ok {
			return nil, false
		}
		var task map[string]any
		if json.Unmarshal(transformed, &task) == nil {
			switch readStringPath(task, "status") {
			case "scheduled", "moderating":
				task["status"] = "queued"
				if encoded, err := json.Marshal(task); err == nil {
					return encoded, true
				}
			}
		}
		return transformed, true
	},
	videoError: func(payload []byte, channel model.ModelChannel, _ string, _ bool) string {
		if service.IsUCloudChannel(channel) {
			return service.UCloudError(payload)
		}
		return ""
	},
}

func readUCloudImageResult(payload []byte) ([]string, bool, string) {
	if message := service.UCloudError(payload); message != "" {
		return nil, false, message
	}
	var result map[string]any
	if err := json.Unmarshal(payload, &result); err != nil {
		return nil, false, err.Error()
	}
	switch readStringPath(result, "task.status") {
	case "moderating", "prompt_queued", "prompt_optimizing", "queued", "generating", "uploading":
		return nil, false, ""
	case "succeeded":
		if value, err := url.Parse(readStringPath(result, "task.output_url")); err == nil && value.Host != "" && (value.Scheme == "https" || value.Scheme == "http") {
			return []string{value.String()}, true, ""
		}
		return nil, true, ""
	default:
		return nil, false, "UCloud 任务状态无效"
	}
}
