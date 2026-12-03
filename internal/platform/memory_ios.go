//go:build ios && cgo

package platform

/*
#include <TargetConditionals.h>
#include <mach/mach.h>
#include <stdint.h>
#include <unistd.h>
#if !TARGET_OS_SIMULATOR
#include <os/proc.h>
#endif

static uint64_t vista_resident_memory(void) {
	mach_task_basic_info_data_t info;
	mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
	if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&info, &count) != KERN_SUCCESS) return 0;
	return info.resident_size;
}

static uint64_t vista_available_memory(void) {
#if TARGET_OS_SIMULATOR
	// The simulator is a macOS process without a device jetsam limit.
	vm_statistics64_data_t info;
	mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
	mach_port_t host = mach_host_self();
	kern_return_t status = host_statistics64(host, HOST_VM_INFO64, (host_info64_t)&info, &count);
	mach_port_deallocate(mach_task_self(), host);
	if (status != KERN_SUCCESS) return 0;
	return ((uint64_t)info.free_count + info.inactive_count + info.speculative_count) * getpagesize();
#else
	return os_proc_available_memory();
#endif
}
*/
import "C"

import "golang.org/x/sys/unix"

func RSS() uint64 {
	bytes := uint64(C.vista_resident_memory())
	recordPeakRSS(bytes)
	return bytes
}

func PeakRSS() uint64 {
	var usage unix.Rusage
	if err := unix.Getrusage(unix.RUSAGE_SELF, &usage); err == nil && usage.Maxrss > 0 {
		recordPeakRSS(uint64(usage.Maxrss))
	}
	RSS()
	return observedPeakRSS.Load()
}

func AvailableMemory() (uint64, error) { return uint64(C.vista_available_memory()), nil }
