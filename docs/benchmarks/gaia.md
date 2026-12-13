# GAIA results

[简体中文](./gaia.zh-CN.md) · [Run the benchmarks](../benchmarks.md)

GAIA validation covers research, reasoning, file handling, and tool use across three difficulty levels.
Accuracy is the number of passed tasks divided by the planned task count, including unsuccessful and missing tasks.
Scores describe the recorded model, services, and test conditions.

## Results

| Date | Vista | Connection | Model | Effort | Coverage | Passed | Accuracy | Answer exposure |
| --- | --- | --- | --- | --- | --- | ---: | ---: | --- |
| [2026-12-12](#2026-12-12) | [965689b2a527](https://github.com/willvar/vista/commit/965689b2a52773c5b9b74287c23fde356c0d1a18) | Custom Responses | `gpt-6.3-astra` | `low` | Full validation set | 138/165 | 83.64% | 4 passes flagged for review |

## 2026-12-12

| Level | Passed / planned | Accuracy | Failed scoring | Timed out |
| --- | ---: | ---: | ---: | ---: |
| 1 | 48/53 | 90.57% | 4 | 1 |
| 2 | 73/86 | 84.88% | 11 | 2 |
| 3 | 17/26 | 65.38% | 8 | 1 |

23 tasks finished autonomously but failed scoring; four hit the 600-second limit. All remain in the denominator.
**This is a raw open-web result, not a contamination-controlled score.**
A screening check flagged four passes where one search or page-reading result contained both a benchmark or answer marker and the entire reference answer as a case-insensitive substring of at least four characters.
This neither establishes copying nor rules out other exposure. No scores were adjusted.
The initial environment setup could not pull prebuilt images and never launched Vista. Scored trials used local builds of the original task Dockerfiles.

### Efficiency and conditions

Across all 165 trials, agent execution totaled 7,109.1 s, with a median of 15.9 s and nearest-rank P95 of 110.1 s.
The traces record 872 model requests and 731 tool starts; 868 model results reported 7,859,693 input and 114,801 output tokens.
Including unsuccessful trials, this amounts to 51.5 s and approximately 57,786 reported tokens per pass.
Usage is incomplete for timed-out requests; total cost is unknown.
Harbor 0.24.0 ran one trial at a time, one attempt per trial, without retries.
The adapter selected the unique discovered model by exact ID rather than relying on an empty default. The executable, tasks, and verifiers were unchanged.
Tested Linux x64 executable SHA-256: `449a363b9a0831d88c0c26a0a23821206f083b3c6218a887ccd8b1e9b685e5a7`.
