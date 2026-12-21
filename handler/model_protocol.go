package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/tigerowo/infinite-canvas/model"
	"github.com/tigerowo/infinite-canvas/service"
)

type aiProtocolRequestMode uint8

const (
	aiProtocolProxyRequest aiProtocolRequestMode = iota
	aiProtocolVideoRequest
	aiProtocolDirectRequest
)

type aiProtocolRequest struct {
	mode         aiProtocolRequestMode
	body         []byte
	contentType  string
	modelName    string
	channel      model.ModelChannel
	endpoint     string
	path         string
	failureLabel string
	protocol     string
	formData     bool
}

type aiProtocolAdapter struct {
	id            string
	path          func(model.ModelChannel, string, string) (string, bool)
	url           func(model.ModelChannel, string, string) (string, bool)
	prepare       func(aiProtocolRequest) (aiProtocolRequest, bool, error)
	copyResponse  func(http.ResponseWriter, *http.Response, *http.Request, model.ModelChannel, aiLogContext, func()) bool
	videoResponse func([]byte, *http.Request, model.ModelChannel, string, bool) ([]byte, bool)
	videoError    func([]byte, model.ModelChannel, string, bool) string
	videoContent  func(http.ResponseWriter, *http.Request, string) bool
	videoID       func(string, string) bool
	uploads       func(model.ModelChannel, map[string]bool) (map[string]directAIUpload, error)
}

// HTTP 混合钩子留在原 handler 包边界，避免 service 反向依赖 handler。
// 表只初始化一次；每阶段只执行自身钩子，bool 表示停止匹配，不表示字段是否改变。
var builtinAIProtocols = []aiProtocolAdapter{
	ucloudAIProtocol,
	{
		id: service.ModelChannelProtocolTokenDance,
		path: func(channel model.ModelChannel, _ string, path string) (string, bool) {
			if !service.IsTokenDanceChannel(channel) {
				return path, false
			}
			if strings.HasPrefix(path, "/videos/") && !strings.HasSuffix(path, "/content") {
				protocol, taskID, ok := parseTokenDanceTaskID(strings.TrimPrefix(path, "/videos/"))
				if ok {
					return tokenDancePollPath(protocol, taskID), true
				}
			}
			return path, true
		},
		prepare:      prepareTokenDanceRequest,
		copyResponse: copyTokenDanceKlingImageResponse,
		videoResponse: func(payload []byte, request *http.Request, channel model.ModelChannel, modelName string, status bool) ([]byte, bool) {
			return transformTokenDanceVideoResponse(payload, request, channel, modelName, status)
		},
		videoError: func(payload []byte, channel model.ModelChannel, _ string, _ bool) string {
			if !service.IsTokenDanceChannel(channel) {
				return ""
			}
			return tokenDancePayloadError(payload)
		},
		uploads: func(model.ModelChannel, map[string]bool) (map[string]directAIUpload, error) {
			return nil, nil
		},
	},
	{
		id: service.ModelChannelProtocolAutoDL,
		path: func(channel model.ModelChannel, modelName string, path string) (string, bool) {
			if !service.IsAutoDLChannel(channel) {
				return path, false
			}
			if path == "/videos" || path == "/audio/speech" {
				return service.AutoDLTaskPath(modelName, false), true
			}
			if strings.HasPrefix(path, "/videos/") && !strings.HasSuffix(path, "/content") {
				return service.AutoDLTaskPath(strings.TrimPrefix(path, "/videos/"), true), true
			}
			return path, true
		},
		prepare: prepareAutoDLRequest,
		copyResponse: copyAutoDLResponse,
		videoResponse: func(payload []byte, _ *http.Request, channel model.ModelChannel, _ string, _ bool) ([]byte, bool) {
			if !service.IsAutoDLChannel(channel) {
				return nil, false
			}
			return transformAutoDLVideoResponse(payload), true
		},
		uploads: func(_ model.ModelChannel, kinds map[string]bool) (map[string]directAIUpload, error) {
			if len(kinds) > 0 {
				return nil, errors.New("AutoDL 参考素材请使用现有云存储上传后的地址")
			}
			return nil, nil
		},
	},
	{
		id:           service.ModelChannelProtocolGemini,
		videoContent: serveGeminiVideoTaskContent,
		path: func(channel model.ModelChannel, modelName string, path string) (string, bool) {
			if !service.IsGeminiChannel(channel) {
				return path, false
			}
			switch path {
			case "/chat/completions":
				return service.GeminiModelActionPath(modelName, "streamGenerateContent") + "?alt=sse", true
			case "/images/generations", "/images/edits", "/audio/speech":
				return service.GeminiModelActionPath(modelName, "generateContent"), true
			case "/videos":
				return service.GeminiModelActionPath(modelName, "predictLongRunning"), true
			}
			if strings.HasPrefix(path, "/videos/") && !strings.HasSuffix(path, "/content") {
				return service.GeminiOperationPath(strings.TrimPrefix(path, "/videos/")), true
			}
			return path, false
		},
		prepare: func(input aiProtocolRequest) (aiProtocolRequest, bool, error) {
			if input.mode == aiProtocolDirectRequest || !service.IsGeminiChannel(input.channel) {
				return input, false, nil
			}
			input.failureLabel = "Gemini"
			if input.mode == aiProtocolProxyRequest && input.endpoint == "/chat/completions" && !geminiStreamRequested(input.body) {
				input.path = service.GeminiModelActionPath(input.modelName, "generateContent")
			}
			var err error
			input.body, err = service.StripGeminiModelField(input.body, input.contentType)
			return input, input.mode == aiProtocolVideoRequest, err
		},
		videoResponse: func(payload []byte, _ *http.Request, channel model.ModelChannel, _ string, _ bool) ([]byte, bool) {
			if service.IsGeminiChannel(channel) {
				return transformGeminiVideoTaskResponse(payload)
			}
			return nil, false
		},
	},
	{
		id: service.ModelChannelProtocolMiMo,
		path: func(_ model.ModelChannel, modelName string, path string) (string, bool) {
			if service.IsMiMoTTSModelName(modelName) && path == "/audio/speech" {
				return "/chat/completions", true
			}
			return path, false
		},
		prepare: func(input aiProtocolRequest) (aiProtocolRequest, bool, error) {
			if input.mode != aiProtocolProxyRequest || !service.IsMiMoTTSModelName(input.modelName) || input.endpoint != "/audio/speech" {
				return input, false, nil
			}
			input.failureLabel = "MiMo TTS"
			var err error
			input.body, input.contentType, err = normalizeMiMoTTSBody(input.body, input.contentType, input.modelName)
			return input, true, err
		},
		copyResponse: func(w http.ResponseWriter, response *http.Response, _ *http.Request, _ model.ModelChannel, context aiLogContext, onFailure func()) bool {
			return copyMiMoTTSResponse(w, response, context, onFailure)
		},
	},
	{
		id: service.ModelChannelProtocolMiniMax,
		path: func(channel model.ModelChannel, modelName string, path string) (string, bool) {
			if (path == "/images/generations" || path == "/images/edits") && service.IsMiniMaxMetasoImageChannel(channel, modelName) {
				return "/v2/image_generation", true
			}
			if (path == "/images/generations" || path == "/images/edits") && service.IsMiniMaxOfficialImageChannel(channel, modelName) {
				if strings.HasSuffix(strings.TrimRight(strings.TrimSpace(channel.BaseURL), "/"), "/v1") {
					return path, true
				}
				return "/v1" + path, true
			}
			if service.IsMiniMaxChannel(channel) && service.IsMiniMaxTTSModelName(modelName) && path == "/audio/speech" {
				return "/v1/t2a_v2", true
			}
			if !isMiniMaxH3Channel(channel, modelName) {
				return path, false
			}
			if path == "/videos" {
				return "/v2/video_generation", true
			}
			if strings.HasPrefix(path, "/videos/") && !strings.HasSuffix(path, "/content") {
				taskID := strings.TrimSpace(strings.TrimPrefix(path, "/videos/"))
				if taskID != "" && !strings.Contains(taskID, "/") {
					return "/v2/query/video_generation/" + url.PathEscape(taskID), true
				}
			}
			return path, true
		},
		prepare:      prepareMiniMaxTTSRequest,
		copyResponse: func(w http.ResponseWriter, response *http.Response, request *http.Request, channel model.ModelChannel, logContext aiLogContext, onFailure func()) bool {
			if (logContext.Endpoint == "/images/generations" || logContext.Endpoint == "/images/edits") && service.IsMiniMaxMetasoImageChannel(channel, logContext.Model) {
				copyMetasoImageResponse(w, response, request, channel, logContext, onFailure)
				return true
			}
			return copyMiniMaxTTSResponse(w, response, request, channel, logContext, onFailure)
		},
		videoResponse: func(payload []byte, request *http.Request, channel model.ModelChannel, modelName string, status bool) ([]byte, bool) {
			if status && isMiniMaxH3Channel(channel, modelName) && strings.Contains(request.URL.Path, "/v2/query/video_generation/") {
				return transformMiniMaxVideoTaskResponse(payload)
			}
			return nil, false
		},
	},
	{
		id: "model:cogvideox3",
		path: func(_ model.ModelChannel, modelName string, path string) (string, bool) {
			if !isCogVideoX3Model(modelName) {
				return path, false
			}
			if path == "/videos" {
				return "/videos/generations", true
			}
			if strings.HasPrefix(path, "/videos/") && !strings.HasSuffix(path, "/content") {
				taskID := strings.TrimSpace(strings.TrimPrefix(path, "/videos/"))
				if taskID != "" && !strings.Contains(taskID, "/") {
					return "/async-result/" + url.PathEscape(taskID), true
				}
			}
			return path, true
		},
	},
	{
		id: service.ModelChannelProtocolAPIMart,
		path: func(channel model.ModelChannel, modelName string, path string) (string, bool) {
			if !isAPIMartChannel(channel, modelName) {
				return path, false
			}
			if path == "/videos" {
				return "/videos/generations", true
			}
			if path == "/images/edits" {
				model := normalizeAPIMartModelName(modelName)
				if strings.Contains(model, "grok-imagine") && strings.Contains(model, "edit") {
					return path, true
				}
				return "/images/generations", true
			}
			if strings.HasPrefix(path, "/videos/") && !strings.HasSuffix(path, "/content") {
				taskID := strings.TrimSpace(strings.TrimPrefix(path, "/videos/"))
				if taskID != "" && !strings.Contains(taskID, "/") {
					return "/tasks/" + url.PathEscape(taskID) + "?language=zh", true
				}
			}
			return path, true
		},
		prepare: func(input aiProtocolRequest) (aiProtocolRequest, bool, error) {
			if !isAPIMartChannel(input.channel, input.modelName) {
				return input, false, nil
			}
			video := input.path == "/videos/generations"
			image := input.mode != aiProtocolVideoRequest && (input.path == "/images/generations" || input.path == "/images/edits")
			if input.mode == aiProtocolDirectRequest {
				video, image = input.endpoint == "/videos", input.endpoint != "/videos"
			}
			var err error
			if video {
				input.failureLabel = "APIMart video"
				input.body, input.contentType, err = normalizeAPIMartVideoBody(input.body, input.contentType, input.modelName, input.channel)
			} else if image {
				input.failureLabel = "APIMart image"
				input.body, input.contentType, err = normalizeAPIMartImageBody(input.body, input.contentType, input.modelName, input.channel)
			}
			return input, video || image, err
		},
		copyResponse: func(w http.ResponseWriter, response *http.Response, request *http.Request, channel model.ModelChannel, context aiLogContext, onFailure func()) bool {
			return isAPIMartChannel(channel, context.Model) && (copyAPIMartImageResponse(w, response, request, channel, context, onFailure) || copyAPIMartVideoResponse(w, response, request, channel, context))
		},
		videoResponse: func(payload []byte, request *http.Request, channel model.ModelChannel, modelName string, status bool) ([]byte, bool) {
			if !isAPIMartChannel(channel, modelName) {
				return nil, false
			}
			if status && strings.Contains(request.URL.Path, "/tasks/") {
				return transformAPIMartTaskResponse(payload, modelName)
			}
			if !status && strings.Contains(request.URL.Path, "/videos/generations") {
				return transformAPIMartCreateVideoResponse(payload, modelName)
			}
			return nil, false
		},
		uploads: func(channel model.ModelChannel, kinds map[string]bool) (map[string]directAIUpload, error) {
			uploads := map[string]directAIUpload{}
			for kind, path := range apimartUploadPaths {
				if kinds[kind] {
					uploads[kind] = directAIUpload{URL: service.BuildModelChannelURL(channel, path), FileField: "file", ResponsePaths: []string{"url"}}
				}
			}
			return uploads, nil
		},
	},
	{
		id: service.ModelChannelProtocolGrok2API,
		path: func(channel model.ModelChannel, modelName string, path string) (string, bool) {
			if strings.EqualFold(strings.TrimSpace(channel.Protocol), service.ModelChannelProtocolGrok2API) && (strings.EqualFold(strings.TrimSpace(modelName), "grok-imagine-video") || strings.EqualFold(strings.TrimSpace(modelName), "grok-imagine-video-1.5")) && path == "/videos" {
				return "/videos/generations", true
			}
			return path, false
		},
	},
	{
		id: service.ModelChannelProtocolArk,
		path: func(channel model.ModelChannel, _ string, path string) (string, bool) {
			if !service.IsArkChannel(channel) {
				return path, false
			}
			if path == "/videos" {
				return "/contents/generations/tasks", true
			}
			if strings.HasPrefix(path, "/videos/") && !strings.HasSuffix(path, "/content") {
				return "/contents/generations/tasks/" + strings.TrimPrefix(path, "/videos/"), true
			}
			return path, true
		},
		prepare: prepareArkSeedanceRequest,
		uploads: func(model.ModelChannel, map[string]bool) (map[string]directAIUpload, error) {
			return nil, nil
		},
	},
	{
		id: "model:agnes",
		videoID: func(modelName string, id string) bool {
			return isAgnesVideoModel(modelName) && strings.HasPrefix(id, "video_")
		},
		url: func(channel model.ModelChannel, modelName string, path string) (string, bool) {
			videoID, ok := agnesVideoQueryID(modelName, path)
			if !ok {
				return "", false
			}
			baseURL := strings.TrimRight(strings.TrimSpace(channel.BaseURL), "/")
			if strings.HasSuffix(strings.ToLower(baseURL), "/v1") {
				baseURL = strings.TrimRight(baseURL[:len(baseURL)-len("/v1")], "/")
			}
			values := url.Values{}
			values.Set("video_id", videoID)
			values.Set("model_name", modelName)
			return baseURL + "/agnesapi?" + values.Encode(), true
		},
	},
	{
		id:   service.ModelChannelProtocolOpenAI,
		path: func(_ model.ModelChannel, _ string, path string) (string, bool) { return path, true },
	},
}

func prepareAIProtocolRequest(input aiProtocolRequest) (aiProtocolRequest, string, error) {
	for _, adapter := range builtinAIProtocols {
		if adapter.prepare == nil {
			continue
		}
		var stop bool
		var err error
		input, stop, err = adapter.prepare(input)
		if err != nil || stop {
			return input, adapter.id, err
		}
	}
	return input, "", nil
}

func copyMetasoImageResponse(w http.ResponseWriter, response *http.Response, request *http.Request, channel model.ModelChannel, logContext aiLogContext, onFailure func()) {
	payload, _ := io.ReadAll(io.LimitReader(response.Body, 512*1024))
	var created struct {
		TaskID string `json:"task_id"`
	}
	errorMessage := ""
	var urls []string
	if json.Unmarshal(payload, &created) != nil || created.TaskID == "" {
		errorMessage = readUpstreamAIErrorMessage(payload, 0)
	} else {
		pollURL := service.BuildModelChannelURL(channel, "/v2/query/image_generation/"+url.PathEscape(created.TaskID))
		ctx, cancel := context.WithTimeout(request.Context(), service.HTTPClientForChannel(channel).Timeout)
		defer cancel()
		urls, errorMessage = pollAsyncImageTask(request.WithContext(ctx), channel, pollURL, readMetasoImageTaskResult, "METASO")
	}
	writeAsyncImagesResponse(w, response.StatusCode, urls, errorMessage, logContext, onFailure)
}

func readMetasoImageTaskResult(payload []byte) ([]string, bool, string) {
	var result map[string]any
	if err := json.Unmarshal(payload, &result); err != nil {
		return nil, false, err.Error()
	}
	if message := readStringPath(result, "error.message"); message != "" {
		return nil, false, message
	}
	switch readStringPath(result, "task.status") {
	case "queued", "running":
		return nil, false, ""
	case "succeeded":
		if imageURL, err := url.Parse(readStringPath(result, "task.content.url")); err == nil && imageURL.Host != "" && (imageURL.Scheme == "https" || imageURL.Scheme == "http") {
			return []string{imageURL.String()}, true, ""
		}
		return nil, true, ""
	case "failed":
		return nil, false, firstNonEmpty(readStringPath(result, "task.error_message"), "秘塔图片任务失败")
	default:
		return nil, false, "秘塔图片任务返回了无效状态"
	}
}

func copyAIProtocolResponse(w http.ResponseWriter, response *http.Response, request *http.Request, channel model.ModelChannel, context aiLogContext, onFailure func()) bool {
	for _, adapter := range builtinAIProtocols {
		if adapter.copyResponse != nil && adapter.copyResponse(w, response, request, channel, context, onFailure) {
			return true
		}
	}
	return false
}

func transformAIProtocolVideoPayload(payload []byte, request *http.Request, channel model.ModelChannel, modelName string, status bool) []byte {
	for _, adapter := range builtinAIProtocols {
		if adapter.videoResponse != nil {
			if result, ok := adapter.videoResponse(payload, request, channel, modelName, status); ok {
				return result
			}
		}
	}
	return payload
}

func readAIProtocolVideoError(payload []byte, channel model.ModelChannel, modelName string, status bool) string {
	for _, adapter := range builtinAIProtocols {
		if adapter.videoError != nil {
			if message := adapter.videoError(payload, channel, modelName, status); message != "" {
				return message
			}
		}
	}
	return ""
}

func isAIProtocolVideoID(modelName string, id string) bool {
	for _, adapter := range builtinAIProtocols {
		if adapter.videoID != nil && adapter.videoID(modelName, id) {
			return true
		}
	}
	return false
}

func toStringSafe(value any) string {
	if value == nil {
		return ""
	}

	switch v := value.(type) {
	case string:
		return v
	default:
		b, err := json.Marshal(v)
		if err != nil {
			return ""
		}
		s := strings.TrimSpace(string(b))
		s = strings.TrimPrefix(s, "\"")
		s = strings.TrimSuffix(s, "\"")
		return s
	}
}

func boolLike(value any) bool {
	switch v := value.(type) {
	case bool:
		return v
	case string:
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "1", "true", "yes", "on":
			return true
		default:
			return false
		}
	case float64:
		return v != 0
	case int:
		return v != 0
	default:
		return false
	}
}

func isEmptyValue(value any) bool {
	if value == nil {
		return true
	}

	switch v := value.(type) {
	case string:
		return strings.TrimSpace(v) == ""
	case []any:
		return len(v) == 0
	case []string:
		return len(v) == 0
	default:
		return false
	}
}

func escapeFormFilename(filename string) string {
	filename = strings.ReplaceAll(filename, "\\", "\\\\")
	return strings.ReplaceAll(filename, `"`, `\"`)
}

func readStringSlice(value any) []string {
	switch v := value.(type) {
	case []string:
		return v
	case []any:
		result := make([]string, 0, len(v))
		for _, item := range v {
			s := strings.TrimSpace(toStringSafe(item))
			if s != "" {
				result = append(result, s)
			}
		}
		return result
	default:
		return nil
	}
}

func normalizeQualityResolution(value string) string {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "low", "standard", "1k":
		return "1K"
	case "medium", "hd", "2k":
		return "2K"
	case "high", "4k":
		return "4K"
	default:
		return ""
	}
}

func nearestAspectRatio(width, height int) (string, bool) {
	value := float64(width) / float64(height)
	options := []struct {
		name  string
		ratio float64
	}{
		{"1:1", 1.0},
		{"1:4", 1.0 / 4.0},
		{"16:9", 16.0 / 9.0},
		{"1:8", 1.0 / 8.0},
		{"21:9", 21.0 / 9.0},
		{"2:3", 2.0 / 3.0},
		{"3:2", 3.0 / 2.0},
		{"3:4", 3.0 / 4.0},
		{"4:1", 4.0},
		{"4:3", 4.0 / 3.0},
		{"4:5", 4.0 / 5.0},
		{"5:4", 5.0 / 4.0},
		{"8:1", 8.0},
		{"9:16", 9.0 / 16.0},
	}

	bestName := ""
	bestDiff := math.MaxFloat64
	for _, option := range options {
		diff := math.Abs(value-option.ratio) / option.ratio
		if diff < bestDiff {
			bestDiff = diff
			bestName = option.name
		}
	}

	if bestDiff <= 0.04 {
		return bestName, true
	}
	return "", false
}

func normalizeAspectRatio(value string) string {
	value = strings.ReplaceAll(strings.TrimSpace(strings.ToLower(value)), " ", "")

	switch value {
	case "", "auto", "adaptive":
		return value
	case "landscape":
		return "16:9"
	case "portrait":
		return "9:16"
	case "square", "square_hd":
		return "1:1"
	case "landscape_16_9":
		return "16:9"
	case "portrait_16_9":
		return "9:16"
	case "landscape_4_3":
		return "4:3"
	case "portrait_4_3":
		return "3:4"
	case "1280x720", "1920x1080", "1024x576", "720x405":
		return "16:9"
	case "720x1280", "1080x1920", "576x1024", "405x720":
		return "9:16"
	case "1024x1024", "1080x1080", "960x960":
		return "1:1"
	default:
		if ratio, ok := normalizeAspectPair(value); ok {
			return ratio
		}
		return value
	}
}

func normalizeAspectPair(value string) (string, bool) {
	var parts []string
	switch {
	case strings.Contains(value, "x"):
		parts = strings.Split(value, "x")
	case strings.Contains(value, "*"):
		parts = strings.Split(value, "*")
	case strings.Contains(value, ":"):
		parts = strings.Split(value, ":")
	default:
		return "", false
	}

	if len(parts) != 2 {
		return "", false
	}

	width, err := strconv.Atoi(parts[0])
	if err != nil || width <= 0 {
		return "", false
	}
	height, err := strconv.Atoi(parts[1])
	if err != nil || height <= 0 {
		return "", false
	}

	if ratio, ok := nearestAspectRatio(width, height); ok {
		return ratio, true
	}

	divisor := gcdInt(width, height)
	return strconv.Itoa(width/divisor) + ":" + strconv.Itoa(height/divisor), true
}

func gcdInt(a, b int) int {
	for b != 0 {
		a, b = b, a%b
	}
	if a < 0 {
		return -a
	}
	return a
}
