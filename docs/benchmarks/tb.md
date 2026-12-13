# Terminal-Bench results

[简体中文](./tb.zh-CN.md) · [Run the benchmarks](../benchmarks.md)

The fixed Terminal-Bench sample covers data processing, code repair, and dependency/build work.
Each result row summarizes one client across the selected tasks and rounds.
This fixed sample tracks task completion and execution overhead across versions and helps detect regressions.

## Results

| Date | Client | Connection | Model | Effort | Coverage | Passed | Model calls | Delegations | Checklist updates |
| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: |
| [2026-12-12](#2026-12-12) | [965689b2a527](https://github.com/willvar/vista/commit/965689b2a52773c5b9b74287c23fde356c0d1a18) | Custom Responses | `gpt-6.3-astra` | `low` | 3 tasks × 3 rounds | 7/9 | 96 | 0 | — |

## 2026-12-12

Log processing and code repair each passed 3/3 trials; the Cython extension build passed 1/3.
The build hit the 900-second limit in rounds two and three, accounting for 82.6% of agent execution time.
These three fixed tasks are not representative of the full Terminal-Bench 2.0 suite.
No child-task starts were observed; the public events do not reliably expose internal checklist updates, so the dash means unknown.

### Efficiency and conditions

Across all 9 trials, agent execution totaled 2,180.0 s, with a median of 24.4 s and nearest-rank P95 of 900.9 s.
The traces record 96 model requests and 86 tool starts; 94 model results reported 1,352,470 input and 19,635 output tokens.
Including unsuccessful trials, this amounts to 311.4 s and approximately 196,015 reported tokens per pass.
Usage is incomplete for timed-out requests; total cost is unknown.
Harbor 0.24.0 ran one trial at a time, one attempt per trial, without retries.
The adapter selected the unique discovered model by exact ID rather than relying on an empty default. The executable, tasks, and verifiers were unchanged.
Tested Linux x64 executable SHA-256: `449a363b9a0831d88c0c26a0a23821206f083b3c6218a887ccd8b1e9b685e5a7`.
