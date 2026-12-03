//go:build ios && !cgo

package platform

// The native iOS bundle always links cgo. Do not guess the device's budget in
// a build without Apple's memory APIs.
func RSS() uint64                      { return 0 }
func PeakRSS() uint64                  { return 0 }
func AvailableMemory() (uint64, error) { return 0, ErrUnsupported }
