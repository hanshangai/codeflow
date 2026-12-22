import { onBeforeUnmount, onMounted, ref } from "vue";

export type ViewportMode = "mobile" | "tablet" | "desktop";

/** 响应式断点沿用布局宽度；可见高度和偏移用于避开移动端键盘。 */
export function useViewport() {
  const mode = ref<ViewportMode>(calcMode());
  const visualViewportHeight = ref(window.innerHeight);
  const visualViewportTop = ref(0);
  const editableFocused = ref(isEditableElement(document.activeElement));
  const keyboardOpen = ref(false);
  const viewport = window.visualViewport;
  let baseViewportWidth = window.innerWidth;
  const initialHeight = viewport && viewport.scale === 1 ? viewport.height : window.innerHeight;
  let baseViewportHeight = initialHeight > 0 ? initialHeight : window.innerHeight;

  /** 跟随键盘与浏览器工具栏变化；双指缩放时保留布局尺寸。 */
  const updateViewport = () => {
    mode.value = calcMode();
    editableFocused.value = isEditableElement(document.activeElement);
    const unscaled = viewport && viewport.scale === 1;
    const height = unscaled ? viewport.height : window.innerHeight;
    const width = window.innerWidth;
    if (width !== baseViewportWidth) {
      baseViewportWidth = width;
      baseViewportHeight = height;
    } else if (height > baseViewportHeight) {
      baseViewportHeight = height;
    }
    visualViewportHeight.value = height;
    visualViewportTop.value = unscaled ? viewport.offsetTop : 0;
    // 以基准可视高度判断键盘压缩，避免 iOS Safari 同时缩小 innerHeight 漏判，也在键盘收起后忽略残留 offsetTop。
    const compressed = baseViewportHeight - height > 120 || window.innerHeight - height > 120;
    const pannedEditable = editableFocused.value && visualViewportTop.value > 0 && baseViewportHeight - height > 40;
    keyboardOpen.value = compressed || pannedEditable;
  };

  /** 聚焦切换后等 activeElement 稳定再刷新键盘状态。 */
  const handleFocusChange = () => {
    queueMicrotask(updateViewport);
  };

  updateViewport();
  onMounted(() => {
    updateViewport();
    window.addEventListener("resize", updateViewport);
    viewport?.addEventListener("resize", updateViewport);
    viewport?.addEventListener("scroll", updateViewport);
    document.addEventListener("focusin", handleFocusChange);
    document.addEventListener("focusout", handleFocusChange);
  });
  onBeforeUnmount(() => {
    window.removeEventListener("resize", updateViewport);
    viewport?.removeEventListener("resize", updateViewport);
    viewport?.removeEventListener("scroll", updateViewport);
    document.removeEventListener("focusin", handleFocusChange);
    document.removeEventListener("focusout", handleFocusChange);
  });

  return { mode, visualViewportHeight, visualViewportTop, keyboardOpen };
}

/** 判断当前聚焦元素是否会唤起系统键盘。 */
function isEditableElement(element: Element | null): boolean {
  if (!element) return false;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  const tag = element.tagName.toLowerCase();
  if (tag === "textarea" || tag === "select") return true;
  if (tag !== "input") return false;
  const type = (element as HTMLInputElement).type.toLowerCase();
  return !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(type);
}

/** 键盘和页面缩放不改变应用的响应式断点口径。 */
function calcMode(): ViewportMode {
  const w = window.innerWidth;
  if (w < 768) return "mobile";
  if (w < 1200) return "tablet";
  return "desktop";
}

