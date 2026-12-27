import type { ErrorCatalog } from "./types.js";

/** Resource pool configuration, stage resource claims, resume reconciliation, and migration errors. */
export const resourceErrors = {
  "resource.field_retired": {
    zh: "字段 {field} 已随统一资源池退役，不再接受写入。请改用调度设置中的资源池与阶段资源声明。",
    en: "Field {field} has been retired in favor of unified resource pools. Configure resource pools and stage resource claims instead.",
  },
  "resource.pools_list": {
    zh: "资源池配置必须是数组。",
    en: "Resource pools must be an array.",
  },
  "resource.pools_limit": {
    zh: "资源池数量不能超过 200 个。",
    en: "At most 200 resource pools are allowed.",
  },
  "resource.pool_invalid": {
    zh: "资源池项格式无效。",
    en: "Resource pool entry is malformed.",
  },
  "resource.pool_id_invalid": {
    zh: "资源池 ID 无效或不存在，不能复用已删除的 ID。",
    en: "Resource pool ID is invalid or unknown; retired IDs cannot be reused.",
  },
  "resource.pool_id_duplicate": {
    zh: "资源池列表存在重复的 ID。",
    en: "Duplicate resource pool ID in list.",
  },
  "resource.pool_name_invalid": {
    zh: "池名称须为 1–80 个字符，且不能包含控制字符。",
    en: "Pool name must be 1–80 characters with no control characters.",
  },
  "resource.pool_name_secret": {
    zh: "池名称不能包含凭据、令牌或密钥。",
    en: "Pool name must not contain credentials, tokens, or secrets.",
  },
  "resource.pool_name_duplicate": {
    zh: "相同范围和对象下已存在同名资源池。",
    en: "A resource pool with the same name already exists in this scope and target.",
  },
  "resource.pool_scope_invalid": {
    zh: "资源池适用范围只能是 host、global、per_project、project 或 workflow。",
    en: "Pool scope must be host, global, per_project, project, or workflow.",
  },
  "resource.pool_target_required": {
    zh: "该适用范围必须指定目标对象。",
    en: "This pool scope requires a targetId.",
  },
  "resource.pool_target_forbidden": {
    zh: "该适用范围不允许指定 targetId。",
    en: "This pool scope must not set a targetId.",
  },
  "resource.pool_target_not_found": {
    zh: "资源池指向的目标对象不存在。",
    en: "Resource pool target does not exist.",
  },
  "resource.pool_release_invalid": {
    zh: "释放时机只能是 run 或 stage。",
    en: "Release timing must be run or stage.",
  },
  "resource.pool_host_release": {
    zh: "宿主机资源池的释放时机固定为 run。",
    en: "Host resource pools must use run release timing.",
  },
  "resource.pool_host_duplicate": {
    zh: "同一台执行机器（含已知同机别名）只能配置一个宿主机资源池。",
    en: "Only one host resource pool may be configured per machine (including known host aliases).",
  },
  "resource.pool_capacity_invalid": {
    zh: "资源池容量必须是 1 到 100 的整数。",
    en: "Pool capacity must be an integer from 1 to 100.",
  },
  "resource.pool_host_capacity_invalid": {
    zh: "宿主机资源池容量必须是 3 到 100 的整数。",
    en: "Host pool capacity must be an integer from 3 to 100.",
  },
  "resource.pool_partition_forbidden": {
    zh: "只有 per_project 资源池允许设置分项目容量。",
    en: "Only per_project pools may define partitionCapacities.",
  },
  "resource.pool_partition_invalid": {
    zh: "分项目容量配置格式无效，容量须为 1 到 100 的整数。",
    en: "partitionCapacities is malformed; each capacity must be an integer from 1 to 100.",
  },
  "resource.pool_partition_project_missing": {
    zh: "分项目容量指向的项目不存在。",
    en: "A project referenced in partitionCapacities does not exist.",
  },
  "resource.pool_partition_duplicate": {
    zh: "分项目容量不能重复指定同一个项目。",
    en: "Duplicate projectId in partitionCapacities.",
  },
  "resource.confirm_removal_invalid": {
    zh: "confirmRemovalIds 必须是字符串 ID 数组。",
    en: "confirmRemovalIds must be an array of pool ID strings.",
  },
  "resource.pool_in_use": {
    zh: "资源池正被引用或仍有在途占用（{summary}），请先移除引用并等待占用释放后再修改范围、释放方式或删除。",
    en: "Resource pool is still referenced or held ({summary}). Clear references and active holds before changing scope, release timing, or deleting.",
  },
  "resource.pool_confirm_removal": {
    zh: "该自动匹配资源池当前命中 {count} 个未结束任务，删除须在 confirmRemovalIds 中显式确认其 ID。",
    en: "This automatic resource pool matches {count} open tasks. Include its ID in confirmRemovalIds to confirm removal.",
  },
  "resource.pool_capacity_below_claim": {
    zh: "资源池容量不能低于已有阶段声明的单项点数（至少 {min} 点）。",
    en: "Pool capacity cannot be lower than an existing stage claim ({min} points minimum).",
  },
  "resource.pool_target_referenced": {
    zh: "该对象正被自动范围资源池引用，请先解除或删除对应资源池后再删除。",
    en: "This target is referenced by a resource pool. Remove the pool reference before deleting it.",
  },
  "resource.pool_host_busy": {
    zh: "该宿主机仍有在途绑定运行，释放或结束运行前不能删除锚连接。",
    en: "This host still has active bound runs; finish or cancel them before deleting the anchor connection.",
  },
  "resource.pool_stage_active": {
    zh: "已有匹配此自动交付池的阶段入场或未决，不能中途追加 stage 自动池。",
    en: "Matching stages are already admitted or pending; cannot add an automatic stage-release pool mid-flight.",
  },
  "resource.claim_active": {
    zh: "当前阶段已有开放或停靠运行，不能原地修改其资源声明或改变已绑定的资源池实例。",
    en: "This stage has an active or parked run; its resource claims or bound pool instances cannot be changed in place.",
  },
  "resource.pool_missing": {
    zh: "阶段引用的资源池已不存在或容量不足以承载其单项声明，不能继续或重开。",
    en: "A resource pool referenced by this stage is missing or its capacity is below the claimed cost.",
  },
  "resource.pool_full": {
    zh: "所需资源池当前余量不足或正在让位给更高顺位任务，无法立即接管。",
    en: "Required resource pools do not have enough available capacity or an earlier request has priority.",
  },
  "resource.host_weight_invalid": {
    zh: "本机算力档位只能是 0、1、2、3 或 null。",
    en: "hostWeight must be 0, 1, 2, 3, or null.",
  },
  "resource.claims_invalid": {
    zh: "资源声明必须是对象数组（最多 32 项），每项含合法 poolId 与正整数 cost。",
    en: "resourceClaims must be an array of up to 32 items with a valid poolId and positive integer cost.",
  },
  "resource.claim_pool_unknown": {
    zh: "资源声明引用了不存在的资源池。",
    en: "Resource claim references an unknown resource pool.",
  },
  "resource.claim_pool_not_claimable": {
    zh: "自动匹配池与宿主机池无需也不能在阶段中显式声明。",
    en: "Host and automatic project/workflow pools cannot be claimed explicitly on a stage.",
  },
  "resource.claim_duplicate": {
    zh: "同一阶段不能重复声明同一个资源池。",
    en: "A stage cannot declare the same resource pool more than once.",
  },
  "resource.claim_cost_invalid": {
    zh: "资源申请点数必须是 1 到当前池可用容量上限（{max}）之间的整数。",
    en: "Claim cost must be an integer from 1 to the pool capacity limit ({max}).",
  },
  "resource.claim_non_agent": {
    zh: "只有代理阶段可以设置本机算力档位或资源声明。",
    en: "Only agent stages may specify hostWeight or resourceClaims.",
  },
  "resource.claim_corrupt": {
    zh: "阶段已存资源声明数据损坏，已拒绝回退为空声明。",
    en: "Stored stage resource claims are corrupted and cannot be treated as empty.",
  },
  "resource.permission_required": {
    zh: "修改资源池或阶段资源保护需要 config:write 权限。",
    en: "Modifying resource pools or stage resource protection requires config:write permission.",
  },
  "resource.stage_token_forbidden": {
    zh: "阶段令牌不能修改资源池、设置非默认算力档位或增删改资源声明。",
    en: "Stage tokens cannot modify resource pools, non-default host weights, or resource claims.",
  },
  "resource.resume_conflict": {
    zh: "当前运行已有进行中或已变化的恢复指令，或会话状态不满足核查条件，操作已拒绝。",
    en: "This run has a conflicting or stale resume request, or the session state does not allow reconciliation.",
  },
  "resource.resume_reconcile_outcome": {
    zh: "核查结论只能是 consumed 或 not_sent。",
    en: "Reconciliation outcome must be consumed or not_sent.",
  },
  "resource.resume_reason_required": {
    zh: "必须填写可复核的核查依据（1–2000 字符）。",
    en: "A verifiable reconciliation reason (1–2000 characters) is required.",
  },
  "resource.migration_required": {
    zh: "检测到未完成切换的旧并发限制，请先使用本地升级工具完成预演、备份校验与切换后再启动。",
    en: "Unmigrated legacy concurrency limits detected. Complete local upgrade preview, backup verification, and cutover before starting.",
  },
  "resource.migration_stale": {
    zh: "升级清单已过期或来源基线发生变化，请重新预演并确认后再切换。",
    en: "Upgrade manifest is stale or source baseline changed. Re-run preview and confirm before applying.",
  },
  "resource.migration_backup_invalid": {
    zh: "升级前一致性备份校验失败（{reason}），已拒绝写入主库。",
    en: "Pre-cutover backup verification failed ({reason}); live database was not modified.",
  },
  "resource.migration_fk_failed": {
    zh: "切换事务外键完整性校验失败，已原子回滚。",
    en: "Foreign-key integrity check failed during cutover; transaction rolled back atomically.",
  },
} as const satisfies ErrorCatalog;
