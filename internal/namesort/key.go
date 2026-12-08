// Package namesort provides Vista's A–Z order for user-visible names.
package namesort

import (
	"strings"
	"unicode"

	"github.com/mozillazg/go-pinyin"
	"golang.org/x/text/unicode/norm"
)

// Key folds case and character width and uses the dictionary's primary
// Pinyin reading for Han characters. Compare keys without changing the labels.
func Key(name string) string {
	name = strings.ToLower(norm.NFKC.String(strings.TrimSpace(name)))
	var key strings.Builder
	key.Grow(len(name))
	args := pinyin.Args{Style: pinyin.Normal}
	for _, r := range name {
		if unicode.Is(unicode.Han, r) {
			if reading := pinyin.SinglePinyin(r, args); len(reading) != 0 {
				key.WriteString(reading[0])
				continue
			}
		}
		key.WriteRune(r)
	}
	return key.String()
}
