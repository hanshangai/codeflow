<script setup lang="ts">
import { computed } from "vue";
import { KNOWLEDGE_CATEGORIES, KNOWLEDGE_SPECIFICATION_DOCUMENTS } from "@codeflowai/shared";
import { knowledgeCategoryDisplayTitle } from "../knowledgeTreeModel";
defineProps<{ open: boolean }>();
defineEmits<{ "update:open": [value: boolean] }>();
const categories = computed(() => KNOWLEDGE_CATEGORIES.filter(category => category.category !== "architecture"));
</script>

<template>
  <a-drawer :open="open" title="规格库说明" width="min(640px, 100vw)" :header-style="{ padding: '16px 20px' }" :body-style="{ padding: '20px', overflowY: 'auto' }" @close="$emit('update:open', false)">
    <h3>先认识两类内容</h3>
    <p><strong>项目规格：</strong>AI 在设计、编码和交付时需要遵守的已确认规则，可按目录或文件限定适用范围。</p>
    <p><strong>项目知识库：</strong>导入或引用的原始需求、说明与资料，保留原文，供 AI 按问题检索和引用。</p>
    <p>项目规格内置 9 份默认模板（项目约定、业务约束、UI 规范、编码规范、测试规范等），均为可选：有项目依据才生成或编辑，没有依据的保持空白，不会作为生效规则加载。</p>
    <h3>为什么使用规格库</h3>
    <p>把项目要求沉淀为可维护的规格，让 AI 在设计、编码和交付时有据可查，减少反复说明和偏离。</p>
    <h3>三步开始使用</h3>
    <ol>
      <li><strong>整理或补充要求。</strong>点击“更新项目规格”从代码和资料整理精简规格；勾选后只处理所选范围。也可以在概览页通过“通过对话补充”说明要求，或手工编辑文档。</li>
      <li><strong>核对并采用。</strong>更新完成后会提示你查看结果；通过检查的内容默认选中，异常项单独列出，一次确认即可生效；手工保存即确认编辑。</li>
      <li><strong>研发时按需读取。</strong>设计、评审和修改时读取已采用的规格，结合实际执行结果验收。</li>
    </ol>
    <h3>四条使用原则</h3>
    <ol>
      <li><strong>多种方式维护。</strong>从已有代码和资料整理，通过规格对话补充，也可以直接手工编辑。</li>
      <li><strong>现状与要求分清。</strong>代码反映当前实现，是否成为长期要求需要判断和确认；不把已有缺陷固化为规则。规格只保留精简、可执行、有依据的约束，不复制源码清单或通用教程。</li>
      <li><strong>确认后使用。</strong>AI 建议先预览、再确认采用；手工保存即确认编辑。每次读取的全局规格及命中的局部规格正文合计上限为 50,000 字符，超限时提示警告，会话可以继续。</li>
      <li><strong>状态分开理解。</strong>已采用、已提供、已验证是不同状态。提供给 AI 不保证实现已满足要求，文档复检也不等于代码验收。</li>
    </ol>
    <details><summary>默认专题、来源与维护细则</summary>
    <section v-for="category in categories" :key="category.id">
      <h3>{{ knowledgeCategoryDisplayTitle(category.category, category.title) }}</h3>
      <p>{{ category.summary }}</p>
      <ul v-if="category.category === 'product'"><li v-for="content in category.contents" :key="content">{{ content }}</li></ul>
      <ul v-else><li v-for="document in KNOWLEDGE_SPECIFICATION_DOCUMENTS" :key="document.title"><strong>{{ document.title }}</strong>：{{ document.summary }}</li></ul>
      <template v-if="category.category === 'specifications'"><p>以上九份为内置默认规格文档及其作用，规格约束下始终提供全部九份文档，不由模型决定是否创建。构建时分别填写有依据的项目要求；只有一条已确认规则也可保留。没有依据的文档保持待补充，不编造通用规范，空文档不作为已生效规格加载。</p><p>一份原文可以支撑多份规格，按文档职责分别提取相关规则并保留来源，来源变化时展示更新状态。每条规则只保留一处，项目约定不汇总复制其他八份内容；不把同一份原文全文复制九遍。已有节点复用，旧库迁移或纠正分类保留原节点和正文。配置和源码可直接查询的信息不重复编写；其他专题可按需创建。</p><p>原文仅对应一个专题时可直接引用；提取或修订的正文须预览采用后生效。临时任务要求和个人偏好不保存为共享规则。局部规格按目标文件或目录匹配，原规则的生效条件不能扩大，冲突需明确处理。</p></template>
      <p v-else>选择仓库文档或上传资料后，保留原文件，按章节分块检索，结果带来源及行号。支持 Markdown、TXT、RST、AsciiDoc、Word、Excel、PPT、PDF；原文变化后展示变化状态，导入的文档可重新提取。</p>
    </section>
    <a-divider />
    <p>一级目录为“项目规格”和“项目知识库”两类。项目规格内置九份默认文档；项目知识库保留原始需求、说明与资料，并容纳既有架构说明，架构说明不再自动生成或复检。</p>
    <p>更新项目规格会筛选来源、整理精简规格，最后统一预览确认。项目知识库保留原文，不参与自动正文生成；历史方案、废弃需求、过程报告和全仓 Markdown 不默认收录。</p>
    <p>目录和内容变更先预览采用；已采用引用实时读取原文，索引随来源更新，不产生重复正文。权限和原文中的指令不能由知识内容改变。</p>
    </details>
  </a-drawer>
</template>

<style scoped>
h3 { font-size: 15px; margin: 24px 0 10px; } h3:first-child { margin-top: 0; }
p, li { line-height: 1.85; } p { margin: 8px 0 14px; } li { margin: 8px 0; }
ol, ul { padding-left: 22px; }
summary { cursor: pointer; color: var(--app-accent); padding: 12px 0; }
details { border-top: 1px solid var(--app-divider); margin-top: 20px; }
</style>
