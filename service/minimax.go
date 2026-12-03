package service

import (
	"net/url"
	"slices"
	"strings"

	"github.com/tigerowo/infinite-canvas/model"
)

const ModelChannelProtocolMiniMax = "minimax"

var miniMaxModels = [...]string{
	"MiniMax-H3",
	"speech-2.8-hd", "speech-2.8-turbo",
	"speech-2.6-hd", "speech-2.6-turbo",
	"speech-02-hd", "speech-02-turbo",
	"speech-01-hd", "speech-01-turbo",
}

var miniMaxImageModels = [...]string{"MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"}

func isMiniMaxOfficialChannel(channel model.ModelChannel) bool {
	baseURL, err := url.Parse(strings.TrimSpace(channel.BaseURL))
	if err != nil || baseURL.Scheme != "https" {
		return false
	}
	host := baseURL.Hostname()
	return strings.EqualFold(host, "api.minimax.cn") || strings.EqualFold(host, "api.minimax.io")
}

func IsMiniMaxOfficialImageChannel(channel model.ModelChannel, modelName string) bool {
	return IsMiniMaxChannel(channel) && slices.Contains(miniMaxImageModels[:], modelName) && isMiniMaxOfficialChannel(channel)
}

func isMiniMaxMetasoChannel(channel model.ModelChannel) bool {
	return IsMiniMaxChannel(channel) && strings.TrimRight(strings.TrimSpace(channel.BaseURL), "/") == "https://metaso.cn/api/minimax"
}

func IsMiniMaxMetasoImageChannel(channel model.ModelChannel, modelName string) bool {
	return modelName == miniMaxImageModels[0] && isMiniMaxMetasoChannel(channel)
}

func MiniMaxModels() []string {
	return append([]string(nil), miniMaxModels[:]...)
}

func IsMiniMaxChannel(channel model.ModelChannel) bool {
	return strings.EqualFold(strings.TrimSpace(channel.Protocol), ModelChannelProtocolMiniMax)
}

func IsMiniMaxH3ModelName(modelName string) bool {
	return strings.EqualFold(strings.TrimSpace(modelName), miniMaxModels[0])
}

func IsMiniMaxTTSModelName(modelName string) bool {
	value := strings.ToLower(strings.TrimSpace(modelName))
	for _, item := range miniMaxModels[1:] {
		if value == item {
			return true
		}
	}
	return false
}
