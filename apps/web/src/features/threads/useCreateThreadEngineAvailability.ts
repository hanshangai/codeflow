import { computed, ref, unref, type Ref } from "vue";
import { message } from "ant-design-vue";
import type { EngineType } from "@codeflowai/shared";

import { useApiContext } from "../../composables/useApiContext";
import { useEngineStore } from "../../store/engine";
import { useEngineKeysStore } from "../../store/engineKeys";
import { resolveEngineKeyActivationIssue, resolveEngineUnavailableIssue } from "../../utils/engineAvailability";
import { isSharedWorkspaceSelectionId } from "../../utils/workspaceId";
import { isCancelledRequestError } from "../../api/request";

type MaybeRef<T> = T | Ref<T>;

/** 为新建会话弹窗提供引擎禁用原因和刷新入口。 */
export function useCreateThreadEngineAvailability(workspaceId: MaybeRef<string>) {
  const { ctx } = useApiContext();
  const engines = useEngineStore();
  const engineKeys = useEngineKeysStore();
  const engineStatusError = ref<string | null>(null);
  const keyStatusError = ref<string | null>(null);
  let refreshGeneration = 0;

  const normalizedWorkspaceId = computed(() => String(unref(workspaceId) ?? "").trim());
  const isSharedWorkspace = computed(() => isSharedWorkspaceSelectionId(normalizedWorkspaceId.value));
  const ENGINE_ORDER: EngineType[] = ["claude", "codex", "antigravity", "dsh"];
  function engineStatus(engine: EngineType) {
    return engines.byTypeForWorkspace(normalizedWorkspaceId.value).get(engine) ?? null;
  }
  function engineKeyState(engine: EngineType) {
    return {
      isSharedWorkspace: isSharedWorkspace.value,
      hasMaintainedKeys: !isSharedWorkspace.value && engineKeys.hasKeysForEngine(engine),
      activeProviderIds: isSharedWorkspace.value ? [] : engineKeys.providerIdsForEngine(engine),
      keyLoadError: keyStatusError.value,
    };
  }
  /** 引擎状态或 Key 配置读取失败、旧 Client 缺少 Antigravity 状态属于硬阻断；凭据缺失保留可选并在弹窗内提示去模型配置。 */
  const disabledEngines = computed<Partial<Record<EngineType, string>>>(() => {
    const result: Partial<Record<EngineType, string>> = {};
    if (engineStatusError.value) {
      for (const engine of ENGINE_ORDER) result[engine] = engineStatusError.value;
      return result;
    }
    for (const engine of ENGINE_ORDER) {
      const status = engineStatus(engine);
      if (engine === "antigravity" && !status) {
        result[engine] = "当前 Client 未返回 Antigravity 引擎状态，请更新或启动对应 Client 后重试";
        continue;
      }
      if (engine === "dsh" && !status) {
        result[engine] = "当前 Client 未返回 DSH 引擎状态，请更新或启动对应 Client 后重试";
        continue;
      }
      if (!keyStatusError.value) continue;
      const keyIssue = resolveEngineKeyActivationIssue(engine, status, engineKeyState(engine));
      if (keyIssue) result[engine] = keyIssue;
    }
    return result;
  });
  const engineHints = computed<Partial<Record<EngineType, string>>>(() => {
    if (engineStatusError.value) return {};
    const result: Partial<Record<EngineType, string>> = {};
    for (const engine of ENGINE_ORDER) {
      if (disabledEngines.value[engine]) continue;
      const status = engineStatus(engine);
      const issue = resolveEngineUnavailableIssue(engine, status, engineKeyState(engine));
      if (issue) result[engine] = issue;
    }
    return result;
  });

  /** 引擎刷新失败先禁用弹窗并向调用方抛错，阻止读取 Key 或继续创建。 */
  async function refreshEngineAvailability(): Promise<void> {
    const workspace = normalizedWorkspaceId.value;
    if (!workspace) return;
    const generation = ++refreshGeneration;
    engineStatusError.value = null;
    keyStatusError.value = null;
    const isCurrent = () => generation === refreshGeneration && workspace === normalizedWorkspaceId.value;

    try {
      await engines.refresh(ctx.value, workspace, { shouldApply: isCurrent });
    } catch (error) {
      if (generation === refreshGeneration && !isCancelledRequestError(error) && workspace === normalizedWorkspaceId.value) {
        engineStatusError.value = `无法读取引擎状态：${error instanceof Error ? error.message : String(error)}`;
      }
      throw error;
    }
    if (generation !== refreshGeneration || workspace !== normalizedWorkspaceId.value) return;
    const scopedEngineState = engines.byWorkspaceId[workspace];
    if (scopedEngineState?.lastError) {
      engineStatusError.value = `无法读取引擎状态：${scopedEngineState.lastError}`;
      return;
    }

    if (isSharedWorkspace.value) return;
    try {
      await engineKeys.refresh(ctx.value, workspace, isCurrent);
    } catch (error) {
      if (isCancelledRequestError(error) || !isCurrent()) return;
      keyStatusError.value = error instanceof Error ? error.message : String(error);
      message.warning(`无法读取大模型 Key 配置：${keyStatusError.value}`);
    }
  }

  return {
    disabledEngines,
    engineHints,
    refreshEngineAvailability,
  };
}
