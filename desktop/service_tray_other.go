//go:build !linux

package main

import "os"

func serviceTrayEnvironment() []string { return os.Environ() }
