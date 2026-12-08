package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/tigerowo/infinite-canvas/model"
)

const ModelChannelProtocolUCloud = "ucloud"

func IsUCloudChannel(channel model.ModelChannel) bool {
	return strings.EqualFold(strings.TrimSpace(channel.Protocol), ModelChannelProtocolUCloud)
}

func UCloudError(payload []byte) string {
	var result struct {
		RetCode int
		Message string
		Error   any
		Task    struct {
			Status       string
			ErrorMessage string `json:"error_message"`
			Error        *struct {
				Message string `json:"message"`
			} `json:"error"`
		}
	}
	if json.Unmarshal(payload, &result) != nil {
		return "UCloud 返回了无效响应"
	}
	if result.RetCode != 0 {
		if result.Message != "" {
			return result.Message
		}
		return fmt.Sprintf("UCloud 请求失败：%d", result.RetCode)
	}
	if result.Task.Status == "failed" || result.Task.Status == "cancelled" || result.Task.Status == "blocked" {
		if result.Task.ErrorMessage != "" {
			return result.Task.ErrorMessage
		}
		if result.Task.Error != nil && strings.TrimSpace(result.Task.Error.Message) != "" {
			return result.Task.Error.Message
		}
		return "UCloud 任务失败"
	}
	switch value := result.Error.(type) {
	case string:
		return value
	case map[string]any:
		if message, ok := value["message"].(string); ok {
			return message
		}
	}
	return ""
}

func PrepareUCloudImageRequest(request *http.Request, channel model.ModelChannel) error {
	raw, err := io.ReadAll(request.Body)
	_ = request.Body.Close()
	if err != nil {
		return err
	}
	var input struct {
		Model       string `json:"model"`
		Prompt      string `json:"prompt"`
		AspectRatio string `json:"aspect_ratio"`
		Resolution  string `json:"resolution"`
		Images      []struct {
			URL    string `json:"url"`
			Width  int    `json:"width"`
			Height int    `json:"height"`
		} `json:"images"`
	}
	if err := json.Unmarshal(raw, &input); err != nil {
		return err
	}
	prepareCtx, cancel := context.WithTimeout(request.Context(), HTTPClientForChannel(channel).Timeout)
	defer cancel()
	references := make([]map[string]string, 0, len(input.Images))
	for _, image := range input.Images {
		data, _, err := readWorkflowMedia(prepareCtx, image.URL, 0)
		if err != nil {
			return err
		}
		mime := http.DetectContentType(data)
		meta := map[string]any{"file_name": "reference" + workflowExtension(mime), "content_type": mime, "file_size": len(data)}
		upload, err := ucloudRequest(prepareCtx, channel, "/image/v1/upload_urls", meta)
		if err != nil {
			return err
		}
		fields := map[string]string{}
		for _, key := range []string{"object_key", "upload_url", "authorization", "bucket", "region"} {
			fields[key], _ = upload[key].(string)
			if fields[key] == "" {
				return errors.New("UCloud 未返回完整上传信息")
			}
		}
		put, err := http.NewRequestWithContext(prepareCtx, http.MethodPut, fields["upload_url"], bytes.NewReader(data))
		if err != nil {
			return err
		}
		put.Header.Set("Content-Type", mime)
		put.Header.Set("Authorization", fields["authorization"])
		put.Header.Set("bucket", fields["bucket"])
		put.Header.Set("ufile_indicated_region", fields["region"])
		response, err := SafeProxyHTTPClient().Do(put)
		if err != nil {
			return err
		}
		_ = response.Body.Close()
		if response.StatusCode < 200 || response.StatusCode >= 300 {
			return fmt.Errorf("参考图上传失败：HTTP %d", response.StatusCode)
		}
		meta["object_key"], meta["width"], meta["height"] = fields["object_key"], image.Width, image.Height
		asset, err := ucloudRequest(prepareCtx, channel, "/image/v1/assets", meta)
		if err != nil {
			return err
		}
		reference, _ := asset["reference"].(map[string]any)
		id, _ := reference["asset_id"].(string)
		if id == "" {
			return errors.New("UCloud 未返回参考图素材 ID")
		}
		references = append(references, map[string]string{"asset_id": id})
	}
	body := map[string]any{
		"model":        input.Model,
		"prompt":       input.Prompt,
		"aspect_ratio": input.AspectRatio,
		"resolution":   input.Resolution,
	}
	if len(references) > 0 {
		body["reference_images"] = references
	}
	return setUCloudJSONRequest(request, body)
}

func PrepareUCloudAudioRequest(request *http.Request, channel model.ModelChannel) error {
	raw, err := io.ReadAll(request.Body)
	_ = request.Body.Close()
	if err != nil {
		return err
	}
	var input struct {
		Model              string  `json:"model"`
		Text               string  `json:"text"`
		Language           string  `json:"language"`
		Speed              float64 `json:"speed"`
		EmotionDescription string  `json:"emotion_description"`
		Voice              *struct {
			Source  string `json:"source"`
			VoiceID string `json:"voice_id"`
		} `json:"voice"`
		ReferenceAudio *struct {
			URL         string `json:"url"`
			FileName    string `json:"file_name"`
			ContentType string `json:"content_type"`
			DurationMs  int    `json:"duration_ms"`
		} `json:"reference_audio"`
	}
	if err := json.Unmarshal(raw, &input); err != nil {
		return err
	}
	voice := map[string]string{}
	if input.ReferenceAudio != nil && strings.TrimSpace(input.ReferenceAudio.URL) != "" {
		prepareCtx, cancel := context.WithTimeout(request.Context(), HTTPClientForChannel(channel).Timeout)
		defer cancel()
		data, detectedMime, err := readWorkflowMedia(prepareCtx, input.ReferenceAudio.URL, 0)
		if err != nil {
			return err
		}
		mime := strings.TrimSpace(input.ReferenceAudio.ContentType)
		if mime == "" {
			mime = strings.TrimSpace(detectedMime)
		}
		fileName := strings.TrimSpace(input.ReferenceAudio.FileName)
		if fileName == "" {
			fileName = "reference" + workflowExtension(mime)
		}
		meta := map[string]any{"file_name": fileName, "content_type": mime, "file_size": len(data)}
		upload, err := ucloudRequest(prepareCtx, channel, "/audio/v1/upload_urls", meta)
		if err != nil {
			return err
		}
		objectKey, _ := upload["object_key"].(string)
		uploadURL, _ := upload["upload_url"].(string)
		if objectKey == "" || uploadURL == "" {
			return errors.New("UCloud 未返回完整音频上传信息")
		}
		put, err := http.NewRequestWithContext(prepareCtx, http.MethodPut, uploadURL, bytes.NewReader(data))
		if err != nil {
			return err
		}
		put.Header.Set("Content-Type", mime)
		response, err := SafeProxyHTTPClient().Do(put)
		if err != nil {
			return err
		}
		_ = response.Body.Close()
		if response.StatusCode < 200 || response.StatusCode >= 300 {
			return fmt.Errorf("参考音频上传失败：HTTP %d", response.StatusCode)
		}
		meta["object_key"], meta["duration_ms"] = objectKey, input.ReferenceAudio.DurationMs
		asset, err := ucloudRequest(prepareCtx, channel, "/audio/v1/assets", meta)
		if err != nil {
			return err
		}
		item, _ := asset["asset"].(map[string]any)
		id, _ := item["asset_id"].(string)
		if id == "" {
			return errors.New("UCloud 未返回参考音频素材 ID")
		}
		voice = map[string]string{"source": "asset", "asset_id": id}
	} else if input.Voice != nil {
		voice = map[string]string{"source": input.Voice.Source, "voice_id": input.Voice.VoiceID}
	}
	body := map[string]any{"model": input.Model, "text": input.Text, "voice": voice}
	if strings.TrimSpace(input.Language) != "" {
		body["language"] = strings.TrimSpace(input.Language)
	}
	if input.Speed > 0 {
		body["speed"] = input.Speed
	}
	if desc := strings.TrimSpace(input.EmotionDescription); desc != "" {
		body["auto_emotion"] = false
		body["emotion_description"] = desc
	}
	return setUCloudJSONRequest(request, body)
}

func setUCloudJSONRequest(request *http.Request, body map[string]any) error {
	payload, err := json.Marshal(body)
	if err != nil {
		return err
	}
	request.Body = io.NopCloser(bytes.NewReader(payload))
	request.ContentLength = int64(len(payload))
	request.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(payload)), nil }
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Idempotency-Key", newID("ucloud"))
	return request.Context().Err()
}

func ucloudRequest(ctx context.Context, channel model.ModelChannel, path string, body any) (map[string]any, error) {
	var payload []byte
	method := http.MethodGet
	if body != nil {
		var err error
		payload, err = json.Marshal(body)
		if err != nil {
			return nil, err
		}
		method = http.MethodPost
	}
	request, err := http.NewRequestWithContext(ctx, method, BuildModelChannelURL(channel, path), bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	SetModelChannelAuthHeader(request, channel)
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := HTTPClientForChannel(channel).Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	payload, err = io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if message := UCloudError(payload); message != "" {
		return nil, errors.New(message)
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, fmt.Errorf("UCloud 请求失败：HTTP %d", response.StatusCode)
	}
	var result map[string]any
	err = json.Unmarshal(payload, &result)
	return result, err
}
