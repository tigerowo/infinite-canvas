package service

import (
	"context"
	"net/http"
	"sort"
	"strings"

	"github.com/tigerowo/infinite-canvas/model"
)

const (
	ModelChannelProtocolOpenAI   = "openai"
	ModelChannelProtocolGrok2API = "grok2api"
	ModelChannelProtocolAPIMart  = "apimart"
	ModelChannelProtocolKIE      = "kie"
	ModelChannelProtocolAutoDL   = "autodl"
	ModelChannelProtocolArk      = "ark"
	ModelChannelProtocolTokenDance = "tokendance"
)

type modelProtocolAdapter struct {
	buildURL  func(model.ModelChannel, string) string
	setAuth   func(*http.Request, model.ModelChannel)
	models    func(model.ModelChannel) ([]string, error)
	testModel func(model.ModelChannel, string) (string, error)
}

type modelProtocolRule struct {
	id      string
	matches func(model.ModelChannel, string) bool
}

var modelProtocolRegistry map[string]modelProtocolAdapter
var modelProtocolIDs = []string{ModelChannelProtocolOpenAI, ModelChannelProtocolGemini, ModelChannelProtocolGrok2API, ModelChannelProtocolMiniMax, ModelChannelProtocolAPIMart, ModelChannelProtocolKIE, ModelChannelProtocolMiMo, ModelChannelProtocolAutoDL, ModelChannelProtocolArk, ModelChannelProtocolTokenDance, ModelChannelProtocolUCloud}

func init() {
	compatible := modelProtocolAdapter{
		buildURL: buildOpenAIModelChannelURL,
		setAuth: func(request *http.Request, channel model.ModelChannel) {
			request.Header.Set("Authorization", "Bearer "+channel.APIKey)
		},
		models:    fetchOpenAIAdminChannelModels,
		testModel: testOpenAIChannelModel,
	}
	modelProtocolRegistry = make(map[string]modelProtocolAdapter, 11)
	for _, id := range modelProtocolIDs {
		modelProtocolRegistry[id] = compatible
	}
	gemini := compatible
	gemini.buildURL = BuildGeminiChannelURL
	gemini.setAuth = func(request *http.Request, channel model.ModelChannel) {
		request.Header.Set("x-goog-api-key", channel.APIKey)
	}
	gemini.models = fetchGeminiAdminChannelModels
	gemini.testModel = testGeminiChannelModel
	modelProtocolRegistry[ModelChannelProtocolGemini] = gemini

	minimax := compatible
	minimax.buildURL = func(channel model.ModelChannel, path string) string {
		return normalizeModelChannelBaseURL(channel.BaseURL) + path
	}
	minimax.models = func(channel model.ModelChannel) ([]string, error) {
		models := MiniMaxModels()
		if isMiniMaxOfficialChannel(channel) {
			models = append(models, miniMaxImageModels[:]...)
		} else if isMiniMaxMetasoChannel(channel) {
			models = append(models, miniMaxImageModels[0])
		}
		return models, nil
	}
	minimax.testModel = func(channel model.ModelChannel, modelName string) (string, error) {
		if IsMiniMaxOfficialImageChannel(channel, modelName) {
			return "MiniMax 官方图片模型配置格式已通过，请在图片创作台验证实际生成。", nil
		}
		if IsMiniMaxMetasoImageChannel(channel, modelName) {
			return "请在图片创作台测试秘塔 H3 Image。", nil
		}
		if IsMiniMaxTTSModelName(modelName) {
			return "MiniMax TTS 模型配置格式已通过。后台不会执行付费语音生成，请在画布中验证实际生成。", nil
		}
		return "MiniMax-H3 是异步视频模型，请在视频创作台测试生成。", nil
	}
	modelProtocolRegistry[ModelChannelProtocolMiniMax] = minimax

	ucloud := compatible
	ucloud.buildURL = minimax.buildURL
	ucloud.models = func(model.ModelChannel) ([]string, error) {
		return []string{"MiniMax-H3", "minimax-h3-lite", "Qwen-Image-2.1", "MiniMax-H3-Image", "indextts2.5", "indextts2"}, nil
	}
	ucloud.testModel = func(channel model.ModelChannel, _ string) (string, error) {
		_, err := ucloudRequest(context.Background(), channel, "/minimax/v2/query/point_packages", nil)
		if err != nil {
			return "", err
		}
		return "UCloud 连接及鉴权通过", nil
	}
	modelProtocolRegistry[ModelChannelProtocolUCloud] = ucloud

	mimo := compatible
	mimo.models = func(model.ModelChannel) ([]string, error) {
		result := MiMoModels()
		sort.Strings(result)
		return result, nil
	}
	mimo.testModel = testMiMoTTSChannelModel
	modelProtocolRegistry[ModelChannelProtocolMiMo] = mimo

	kie := compatible
	kie.models = func(model.ModelChannel) ([]string, error) {
		result := kieMarketModels()
		sort.Strings(result)
		return result, nil
	}
	modelProtocolRegistry[ModelChannelProtocolKIE] = kie
	autodl := compatible
	autodl.buildURL = func(channel model.ModelChannel, path string) string {
		return BuildAutoDLURL(channel.BaseURL, path)
	}
	autodl.setAuth = func(request *http.Request, channel model.ModelChannel) {
		request.Header.Set("Authorization", channel.APIKey)
	}
	autodl.models = func(channel model.ModelChannel) ([]string, error) {
		workflows, err := AutoDLWorkflows(channel.BaseURL)
		ids := make([]string, 0, len(workflows))
		for _, workflow := range workflows {
			ids = append(ids, workflow.UUID)
		}
		return ids, err
	}
	autodl.testModel = func(channel model.ModelChannel, modelName string) (string, error) {
		if _, err := AutoDLWorkflowDetail(channel.BaseURL, modelName); err != nil {
			return "", err
		}
		return "AutoDL 工作流目录可读取；Token 和真实生成请在对应创作入口测试。", nil
	}
	modelProtocolRegistry[ModelChannelProtocolAutoDL] = autodl

	ark := compatible
	ark.testModel = testArkSeedanceChannelModel
	modelProtocolRegistry[ModelChannelProtocolArk] = ark
	tokenDance := compatible
	tokenDance.buildURL = BuildTokenDanceChannelURL
	modelProtocolRegistry[ModelChannelProtocolTokenDance] = tokenDance
	glm := compatible
	glm.testModel = testGLMTTSChannelModel
	modelProtocolRegistry["model:glm-tts"] = glm
}

// 发现模型、配置测试与生成的命中规则不同，分别保留原有优先级。
var modelDiscoveryRules = []modelProtocolRule{
	{ModelChannelProtocolUCloud, func(channel model.ModelChannel, _ string) bool { return IsUCloudChannel(channel) }},
	{ModelChannelProtocolAutoDL, func(channel model.ModelChannel, _ string) bool { return IsAutoDLChannel(channel) }},
	{ModelChannelProtocolGemini, func(channel model.ModelChannel, _ string) bool { return IsGeminiChannel(channel) }},
	{ModelChannelProtocolMiniMax, func(channel model.ModelChannel, _ string) bool { return IsMiniMaxChannel(channel) }},
	{ModelChannelProtocolMiMo, func(channel model.ModelChannel, _ string) bool { return IsMiMoChannel(channel) }},
	{ModelChannelProtocolArk, func(channel model.ModelChannel, _ string) bool { return IsArkChannel(channel) }},
	{ModelChannelProtocolKIE, func(channel model.ModelChannel, _ string) bool { return isKIEAdminChannel(channel) }},
}

var modelConfigTestRules = []modelProtocolRule{
	{ModelChannelProtocolUCloud, func(channel model.ModelChannel, _ string) bool { return IsUCloudChannel(channel) }},
	{ModelChannelProtocolAutoDL, func(channel model.ModelChannel, _ string) bool { return IsAutoDLChannel(channel) }},
	{ModelChannelProtocolMiniMax, func(channel model.ModelChannel, _ string) bool { return IsMiniMaxChannel(channel) }},
	{ModelChannelProtocolArk, func(channel model.ModelChannel, _ string) bool { return IsArkChannel(channel) }},
}

var modelGenerationTestRules = []modelProtocolRule{
	{ModelChannelProtocolAutoDL, func(channel model.ModelChannel, _ string) bool { return IsAutoDLChannel(channel) }},
	{"model:glm-tts", func(_ model.ModelChannel, modelName string) bool {
		return strings.EqualFold(strings.TrimSpace(modelName), "glm-tts")
	}},
	{ModelChannelProtocolMiMo, func(_ model.ModelChannel, modelName string) bool { return IsMiMoTTSModelName(modelName) }},
	{ModelChannelProtocolGemini, func(channel model.ModelChannel, _ string) bool { return IsGeminiChannel(channel) }},
}

func modelProtocolForChannel(channel model.ModelChannel) modelProtocolAdapter {
	protocol := strings.TrimSpace(channel.Protocol)
	if adapter, ok := modelProtocolRegistry[protocol]; ok {
		return adapter
	}
	for _, id := range modelProtocolIDs {
		if strings.EqualFold(protocol, id) {
			return modelProtocolRegistry[id]
		}
	}
	return modelProtocolRegistry[ModelChannelProtocolOpenAI]
}

func IsArkChannel(channel model.ModelChannel) bool {
	return strings.EqualFold(strings.TrimSpace(channel.Protocol), ModelChannelProtocolArk)
}

func IsTokenDanceChannel(channel model.ModelChannel) bool {
	return strings.EqualFold(strings.TrimSpace(channel.Protocol), ModelChannelProtocolTokenDance)
}

func matchModelProtocol(rules []modelProtocolRule, channel model.ModelChannel, modelName string) (modelProtocolAdapter, bool) {
	for _, rule := range rules {
		if rule.matches(channel, modelName) {
			return modelProtocolRegistry[rule.id], true
		}
	}
	return modelProtocolRegistry[ModelChannelProtocolOpenAI], false
}
