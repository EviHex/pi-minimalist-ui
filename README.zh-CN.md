# pi-minimalist

[English](README.md) | **简体中文** | [Français](README.fr.md)

> 本文翻译自英文版 [README.md](README.md),如有出入以英文版为准。命令、设置名和 JSON 键保持英文原样,方便你在界面里对照。

**少滚动,给答案留出更多空间。**

让 [Pi](https://pi.dev) 的对话记录更安静:把冗长的工具调用折成一行摘要,需要时再展开完整输出。

## 效果对比

**之前:** 一次工具调用占掉大半个屏幕。

<img width="656" height="550" alt="before" src="https://github.com/user-attachments/assets/aa1602f7-5db1-49b8-a4d3-cbd1aef69ea0" />

**之后:** 同一次调用,只占一行。

<img width="699" height="50" alt="after" src="https://github.com/user-attachments/assets/c0e8bca4-afa7-42c1-9bf0-69f267d18d9f" />

**点击**折叠的一行,会把它展开成多行。点击其中一行,只看这一行的输出。点击展开区域上方的 `▾ Expanded · click to fold`,可以重新折叠。

<img src="docs/click.png" width="600" alt="点击折叠的一行会展开成多行;点击其中一行只展开这一行">

按 **Ctrl+O** 展开工具输出,包括 diff 和语法高亮。展开后的行会自动换行显示长命令,不会截断。会话内容不会被删除,模型也看得到全部内容;只有显示方式改变。

## 安装

```bash
pi install npm:pi-minimalist
```

重启 Pi,工具调用就会显示为紧凑的一行。不需要任何配置。

## 选择你想要的安静程度

运行 **`/minimalist`** 可以实时修改设置。设置分成三个带标题的部分。树形连线显示哪个设置依赖哪个;子设置只在它上面的设置打开时才显示:

- **Appearance**(外观):符号集(Unicode 或 ASCII)、每行左侧的彩色竖条,以及工具调用的运行时间。
- **One-line rows**(单行显示):**Shrink output blocks to one line** 把工具调用和思考内容都显示为单行。在它下面可以选择哪些工具保留自己的卡片(**Excluded tools**:输入关键字搜索,在工具上按 Enter 即可切换)、运行中的工具调用怎样显示(与其他行合并、单独占一行,或像 Ctrl+O 一样展开),以及(在 **Shrink thinking output** 下面)思考内容在生成时是否展开。两者结束后都可以再保持这个样子几秒(默认 3 秒)。
- **Merging rows**(合并行):**Merge consecutive rows into one** 把连续的行合并成一条摘要,例如 `read ×2, edit ×1`。在它下面,**Show only the final reply**(只显示最终回复)让最新的回复保持在视线中心,之前的内容折叠成耗时、工具计数或可点击的分段摘要(见下文)。**Apply only to earlier turns**(只用于之前的轮次)让当前这一轮完全可见,直到你发出下一个 prompt。

关闭一个设置时,它下面的选择会被保留,再次打开时恢复。

全新安装默认使用 **`full`** 预设(见下文):紧凑工具行、合并调用和紧凑思考行。只显示最终回复需要手动开启。如果你想逐条看到每次调用,请选择 `lite`。

### 预设

`/minimalist` 顶部的 **Preset** 一行,可以一次设置五个选项:**Shrink output blocks to one line**、**Shrink tool call output**、**Shrink thinking output**、**Merge consecutive rows into one** 和 **Show only the final reply**。

| 预设 | 效果 |
| --- | --- |
| `off` | Pi 原生的工具卡片。 |
| `lite` | 单行工具行,每次调用各占一行。 |
| `full` | `lite` 加上合并连续调用和紧凑思考行。 |
| `max` | `full` 加上只显示最终回复(`Worked for …`,配合 `activitySummary: "segments"` 时为分段摘要)。 |
| `custom` | 这五个选项使用你自己的值。 |

<img src="docs/presets.png" width="600" alt="预设选择界面">

预设不会覆盖你的设置。选中 `off`、`lite`、`full` 或 `max` 时,只有那五行会变灰并显示预设的值,在它们上面按 Enter 没有任何作用。其他选项(外观设置、Expand ongoing tool call 等)仍然归你所有,只要它上面的设置是打开的,就可以继续编辑(预设关闭某一行时,它下面的设置也会隐藏)。你自己的值会被保留,选回 `custom` 时会恢复。第一次选择 `custom` 时,会从 `lite` 开始。

**升级说明:** 如果你的设置里已经有 `minimalist` 配置块,你会继续停留在 `custom`,你的值都会保留。只有一条新规则:如果上面的设置是关闭的,它下面的设置会被忽略,例如 **Merge consecutive rows into one** 关闭时的 **Show only the final reply**。只有完全没有 `minimalist` 设置的用户才会从 `full` 开始,这会让思考行变得紧凑。想换一种外观,修改 **Preset** 即可。

### 分段摘要(segments)

开启 **Show only the final reply**(`foldIntermediateActivity`,或直接使用 `max` 预设)后,把 `activitySummary` 设为 `"segments"`,会把一整轮折叠成一行,按工作类型分段,每段都可点击:

```text
 ▌ think 20s · read ×2 · text ×1 · bash ×2
```

开启方式:

```json
"minimalist": { "preset": "max", "activitySummary": "segments" }
```

默认仍是 `elapsed time`,`segments` 需要手动开启。如果没有开启 **Show only the final reply**,就没有可折叠的内容;被排除的工具卡片或用户消息等可见行会切断本轮,摘要不会跳过它们。

- **点击某个分段**(如 `read ×2`)只展开该分段的行,按原始顺序显示在摘要下方、最终回复上方;再点一次收起。展开后的行仍可继续点击查看该行完整输出。
- 工具按工具名分组(`read ×2`),思考合并为 `think`,中间回复说明合并为 `text ×N`,同样可点击展开。
- `think` 显示本轮思考耗时(多个 thinking run 求和),思考流式输出时会实时累加。重放的历史会话没有计时,只显示 `think`;多个 thinking run 时显示 `think ×N`。
- 只有需要表达状态时才出现符号:`•` 运行中、`✗` 失败(同一分组里既有失败又有运行时两个符号都会显示)、`▾` 已展开。折叠的工具/文本分段是 `name ×N`;折叠的 `think` 显示耗时或裸 `think`。
- 用户直接展开的行(Ctrl+O)或通过 **Expand ongoing tool call** 保持展开的运行中工具,会按原位置显示在摘要下方;摘要本身固定在行首。
- 最终回复永远不会被折叠。

### 日常操作

| 操作 | 作用 |
| --- | --- |
| `/minimalist` | 打开设置(`/minimalist config` 也可以) |
| `/minimalist status` | 显示当前设置 |
| Ctrl+O | 展开或折叠工具输出 |
| Ctrl+T | 展开或折叠思考内容 |

设置会作用于已有的对话历史,并保存为全局设置。如果某个符号在你的终端里显示不正常,请选择 **Symbol set → ASCII**。不需要 Nerd Font。

## 回到 Pi 的默认外观

关闭 **Shrink output blocks to one line** 即可恢复原生工具卡片和思考内容;只关闭 **Shrink tool call output** 则只恢复工具卡片。也可以选择 `off` 预设。

要完全禁用这个扩展,运行 `pi config`,禁用 pi-minimalist,然后重启 Pi。

## 兼容性

已在 Pi **1.9.1** 上测试。Pi 的更新可能影响渲染兼容性;请[反馈问题](https://github.com/EviHex/pi-minimalist/issues),并附上你的 Pi 版本、终端和一张截图。

[MIT 许可证](LICENSE)。
