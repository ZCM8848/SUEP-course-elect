# SUEP EAMS 内网只读采集交接文档（供内网 PC Agent 执行）

## 1. 任务目标
在已接入 EasyConnect / 学校内网的 Windows PC 上，**只读采集**上海电力大学教务系统（树维 EAMS）的选课课程数据结构样本（尤其是 `arrangeInfo` 上课时间、周次位图 `weekState`、节次 `startUnit`/`endUnit`、教室 `rooms`、`queryStdCount` 余量字段、`defaultPage.action` 中 `electedIds` 及节次时间表线索），并完成自动脱敏与结构校验，生成一个可安全回传开发机的 `handoff_bundle/` 文件夹。

开发机拿到该交接包后，将据此校准 [backend/schedule.py](../../backend/schedule.py) 与前端课程表冲突检测逻辑。

---

## 2. 严格安全与隐私红线（必须遵守）
1. **严格只读**：禁止调用 `stdElectCourse!batchOperator.action` 或任何选课/退课 POST 接口。
2. **禁止落盘凭据**：禁止在任何文件、日志、命令参数或终端输出中写入明文密码、Cookie、`JSESSIONID`、`CASTGC` 等认证凭据。
3. **禁止回传原始数据**：`tools/eams_collector/output_raw/` 可能包含个人页面信息，仅留在内网 PC；回传时**只拷走** `tools/eams_collector/handoff_bundle/`。
4. **必须通过审计**：`handoff_bundle/pii_audit.json` 中的 `"passed"` 必须为 `true`。

---

## 3. 执行步骤（Windows PowerShell）

### 第一步：环境与连通性预检
在仓库根目录运行：

```powershell
python tools\eams_collector\01_check_env.py
```

关注输出 JSON 中的：
- `dependencies`：`requests`、`lxml`（`_jsonnet` 可选，脚本内置了纯 Python JS 字面量解析兜底）。
- `network.eams.reachable`：若为 `false`，请先确认 EasyConnect 已连接。
- `network.eams.needs_no_verify_ssl`：若为 `true`，后续命令加上 `--no-verify-ssl`。
- `auth.saved_cookie_valid`：若为 `true`，可直接运行第二步路线 A。

---

### 第二步：只读采集（二选一）

#### 路线 A（推荐）：脚本自动只读采集
如果已有本地保存的 Cookie：
```powershell
python tools\eams_collector\02_collect_eams.py
```
（若预检提示 SSL 证书问题，追加 `--no-verify-ssl`。）

若无已保存 Cookie，二选一：
- **使用环境变量 Cookie**（仅当前终端进程有效）：
  ```powershell
  $env:EAMS_COOKIE="从浏览器复制的 Cookie"
  python tools\eams_collector\02_collect_eams.py --cookie-env EAMS_COOKIE
  Remove-Item Env:EAMS_COOKIE
  ```
- **交互式内存登录**（密码不回显、不落盘）：
  ```powershell
  python tools\eams_collector\02_collect_eams.py --login
  ```

#### 路线 B（兜底）：浏览器 F12 / HAR 导出导入
遇到 IDS 验证码或 EasyConnect 拦截 Python HTTP 时使用：
1. 在内网 PC 浏览器打开教务选课页，按 `F12` → `Network`。
2. 刷新/进入选课批次页面（触发 `innerIndex.action`、`defaultPage.action`、`data.action`、`queryStdCount.action`；如方便也访问一次“我的课表”触发 `courseTableForStd.action`）。
3. 右键请求列表 → `Save all as HAR with content`，保存为 `eams.har`（放于仓库外临时路径）。
4. 运行转换脚本（脚本会立即丢弃全部请求头与 Cookie）：
   ```powershell
   python tools\eams_collector\02b_import_browser_files.py --har "C:\path\to\eams.har"
   ```
   也可手动传入单个响应文件：
   ```powershell
   python tools\eams_collector\02b_import_browser_files.py `
     --election-id "批次ID" `
     --data-file "data.js" `
     --default-page "defaultPage.html" `
     --status-file "queryStdCount.js"
   ```

---

### 第三步：脱敏、结构分析与 PII 审计
请替换为当前账号本人的学号和姓名（仅用于强制脱敏与扫描，不会写入输出）：

```powershell
python tools\eams_collector\03_sanitize_and_analyze.py `
  --redact-student-id "你的学号" `
  --redact-name "你的姓名"
```

确认退出码为 `0` 且输出 `PII 审计结果: PASS`。

---

## 4. 常见问题排查

| 现象 | 原因与处理 |
| --- | --- |
| `SSLError` | 在 `02_collect_eams.py` 后加上 `--no-verify-ssl` |
| `IDS 登录失败: 需要验证码` | 改走 **路线 B**，用浏览器完成登录并导出 HAR / 响应文件 |
| 缺少 `_jsonnet` | 无需强装，`_common.py` 内置了纯 Python JS 字面量解析兜底 |
| `data.action` 课程数为 0 | 当前批次尚未开放选课或无可选课程；可尝试采集其他历史/开放批次，或查看 `default_page_hints.json` 中是否包含结构线索 |
| `pii_audit.json` 显示 `FAIL` | 查看 `findings` 定位字段，切勿直接回传；手动清理敏感值或调整脱敏参数后重跑 `03_sanitize_and_analyze.py` |

---

## 5. 回传清单
请**只将** `tools/eams_collector/handoff_bundle/` 目录中的以下 **6 个文件** 拷回开发机：

- [ ] `schema_report.md`（字段类型、分布、节次/周次统计及 `backend/schedule.py` 干跑兼容性结果）
- [ ] `sample_courses.json`（脱敏后的分层抽样课程样本，覆盖多时段、单双周、半学期、周末、晚课、空时间、满额/有余量等）
- [ ] `sample_status.json`（脱敏后的 `queryStdCount` 样本）
- [ ] `default_page_hints.json`（非 PII 的 JS 变量、节次钟点与表格表头线索）
- [ ] `sample_elected.json`（`electedIds` 数量与脱敏匹配示例）
- [ ] `pii_audit.json`（确认 `"passed": true`）

> 再次确认：**不要**回传 `tools/eams_collector/output_raw/`、任何 `.har` 文件或 Cookie/密码。
> 任务完成后建议删除内网 PC 上的 `output_raw/` 与临时 `.har` 文件。
