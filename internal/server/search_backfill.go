package server

import (
	"context"
	"log"
	"time"
)

func (a *App) backfillMessageSearch() {
	timer := time.NewTimer(3 * time.Second)
	defer timer.Stop()
	for {
		select {
		case <-a.ctx.Done():
			return
		case <-timer.C:
		}
		ctx, cancel := context.WithTimeout(a.ctx, 100*time.Millisecond)
		done, err := a.store.BackfillMessageSearch(ctx)
		timedOut := ctx.Err() == context.DeadlineExceeded
		cancel()
		if done && err == nil {
			return
		}
		delay := 125 * time.Millisecond
		if err != nil {
			if a.ctx.Err() != nil {
				return
			}
			if !timedOut {
				log.Printf("message search backfill: %v", err)
				delay = 5 * time.Second
			}
		}
		timer.Reset(delay)
	}
}
