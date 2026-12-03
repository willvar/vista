<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { DatePicker, parseDate, type DateValue } from '@ark-ui/vue/date-picker'
import { IconCalendar, IconChevronLeft, IconChevronRight } from '@tabler/icons-vue'
import { Button, Input, Popover } from './ui'
import ScheduleClockInput from './ScheduleClockInput.vue'
import { clockWithSeconds, scheduleClock, scheduleDateTime } from './state/scheduleTiming'

const props = defineProps<{ id: string; value?: string; timeZone: string; disabled?: boolean; invalid?: boolean }>()
const emit = defineEmits<{ 'update:value': [value: string] }>()
const { t, locale } = useI18n()
const open = ref(false)
const date = ref('')
const focusedDate = shallowRef<DateValue>()
const clock = ref('09:00:00')
const selected = computed(() => date.value ? [parseDate(date.value)] : [])
const display = computed(() => {
  const value = props.value || ''
  // Saved wall times contain T. Show seconds, but don't rewrite a draft as it is typed.
  const saved = value.includes('T') ? scheduleDateTime(value) : ''
  return saved ? `${saved.slice(0, 10)} ${clockWithSeconds(saved.slice(11))}` : value
})
const validClock = computed(() => scheduleClock(clock.value))
const minimum = parseDate('1970-01-01')
const panelStyles = { root: { maxWidth: 'calc(100vw - 1rem)',
  maxHeight: 'min(calc(var(--viewport-height) - 1rem), var(--available-height, 100dvh))',
  overflowY: 'auto', overscrollBehavior: 'contain' } } as const

function changeOpen(next: boolean) {
  if (next && !open.value) {
    const current = scheduleDateTime(props.value)
    date.value = current.slice(0, 10)
    focusedDate.value = selected.value[0]
    clock.value = clockWithSeconds(current.slice(11) || '09:00')
  }
  open.value = next
}
function apply() {
  if (!date.value || !validClock.value) return
  emit('update:value', `${date.value} ${clockWithSeconds(validClock.value)}`)
  open.value = false
}
</script>

<template>
  <div class="schedule-date-time">
    <Input :id="id" :value="display" :disabled="disabled" :status="invalid ? 'error' : undefined"
      placeholder="YYYY-MM-DD HH:mm:ss" maxlength="32" autocomplete="off" spellcheck="false" @update:value="emit('update:value', $event)" />
    <Popover :open="open" placement="bottomRight" :aria-label="t('schedulePickDateTime')" :styles="panelStyles" @update:open="changeOpen">
      <Button :disabled="disabled" :aria-label="t('schedulePickDateTime')" :title="t('schedulePickDateTime')"><IconCalendar aria-hidden="true" /></Button>
      <template #content>
        <div class="schedule-date-panel">
          <DatePicker.Root v-model:focused-value="focusedDate" inline :value="selected" :min="minimum" :time-zone="timeZone" :locale="locale" :close-on-select="false"
            :translations="{ prevTrigger: () => t('schedulePreviousMonth'), nextTrigger: () => t('scheduleNextMonth') }"
            @value-change="date = $event.value[0]?.toString() || ''">
            <DatePicker.View view="day">
              <DatePicker.ViewControl class="schedule-calendar-heading">
                <DatePicker.PrevTrigger as-child><Button variant="text"><IconChevronLeft aria-hidden="true" /></Button></DatePicker.PrevTrigger>
                <DatePicker.RangeText />
                <DatePicker.NextTrigger as-child><Button variant="text"><IconChevronRight aria-hidden="true" /></Button></DatePicker.NextTrigger>
              </DatePicker.ViewControl>
              <DatePicker.Context v-slot="calendar">
                <DatePicker.Table class="schedule-calendar">
                  <DatePicker.TableHead>
                    <DatePicker.TableRow>
                      <DatePicker.TableHeader v-for="weekDay in calendar.weekDays" :key="weekDay.long" :title="weekDay.long">{{ weekDay.short }}</DatePicker.TableHeader>
                    </DatePicker.TableRow>
                  </DatePicker.TableHead>
                  <DatePicker.TableBody>
                    <DatePicker.TableRow v-for="(week, index) in calendar.weeks" :key="index">
                      <DatePicker.TableCell v-for="day in week" :key="day.toString()" :value="day">
                        <DatePicker.TableCellTrigger class="schedule-day">{{ day.day }}</DatePicker.TableCellTrigger>
                      </DatePicker.TableCell>
                    </DatePicker.TableRow>
                  </DatePicker.TableBody>
                </DatePicker.Table>
              </DatePicker.Context>
            </DatePicker.View>
          </DatePicker.Root>
          <ScheduleClockInput v-model:value="clock" :aria-label="t('scheduleTime')" :invalid="!validClock" />
          <p v-if="!validClock" class="schedule-clock-error" role="status">{{ t('scheduleInvalidClock') }}</p>
          <div class="schedule-date-actions">
            <Button @click="changeOpen(false)">{{ t('cancel') }}</Button>
            <Button variant="primary" :disabled="!date || !validClock" @click="apply">{{ t('scheduleConfirmTime') }}</Button>
          </div>
        </div>
      </template>
    </Popover>
  </div>
</template>

<style scoped>
.schedule-date-time { display: flex; gap: .5rem; min-width: 0; }
.schedule-date-time :deep(.ui-input) { flex: 1; }
.schedule-date-panel { width: min(19rem, calc(100vw - 2.5rem)); display: grid; gap: .65rem; }
.schedule-calendar-heading { display: flex; align-items: center; justify-content: space-between; gap: .35rem; }
.schedule-calendar { width: 100%; table-layout: fixed; border-spacing: .14rem; text-align: center; }
.schedule-calendar th { color: var(--muted); font-size: var(--font-size-small); font-weight: normal; }
.schedule-day { width: 100%; min-height: 2rem; border: 0; padding: 0; border-radius: var(--control-radius); background: transparent; color: var(--text); font: inherit; cursor: pointer; }
.schedule-day:hover { background: var(--hover); }
.schedule-day[data-outside-range], .schedule-day[data-disabled] { color: var(--muted); }
.schedule-day[data-disabled] { cursor: default; }
.schedule-day[data-selected] { background: var(--primary); color: var(--primary-text); }
.schedule-day:focus-visible { outline: var(--focus-outline, 2px solid var(--accent)); }
.schedule-clock-error { margin: 0; color: var(--danger); font-size: var(--font-size-small); }
.schedule-date-actions { display: flex; justify-content: flex-end; gap: .5rem; }
@media (pointer: coarse) { .schedule-date-time :deep(.ui-btn), .schedule-date-actions :deep(.ui-btn) { min-height: 44px; } }
</style>
