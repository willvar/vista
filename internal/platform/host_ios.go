package platform

import (
	"os"
	"strings"
)

func HostOS() string {
	if version := strings.TrimSpace(os.Getenv("VISTA_IOS_RELEASE")); version != "" {
		return "iOS · " + version
	}
	return "iOS"
}
