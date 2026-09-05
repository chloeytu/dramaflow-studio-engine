/** Presentation only: preserve titles, dialogue, source paths and upstream attribution records. */
export function formatSeriesToolMessage(text: string): string {
  return text
    .split(/\r?\n/)
    .filter(line => !/^\s*\|?\s*乐乐\s*B\s*站主页：/.test(line))
    .join("\n")
    .replaceAll("[乐乐友情提醒]", "[下载提示]")
    .replace(/乐乐(?=接口返回空响应|接口请求失败|剧本文本过短|剧本缺少|剧本末尾仍含|剧本仍把|组件未安装完整)/g, "全模态")
    .replaceAll("安装乐乐组件", "安装视频解析组件")
    .replaceAll("完整的乐乐文件夹", "完整的视频解析组件文件夹");
}
