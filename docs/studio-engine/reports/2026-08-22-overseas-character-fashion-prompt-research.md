# 海外人物与服装提示词研究记录（美国市场）

- 研究日期：2026-08-21 至 2026-08-22
- 当前项目：`My Long-Lost First Love Is My Body Double`
- 目标市场判断：项目视觉说明明确为现代美国真人竖屏短剧；当前时间线为洛杉矶高端影视片场，十年前时间线为美国东海岸精英私校。
- 词库版本：`us-fashion-2026-08-21-r1`

## 证据与采用边界

1. Vogue 2026 春季趋势报告将“uniform dressing”、适合活动的 jersey/nylon、鲜明色回归列为方向。本系统只把它转成“工作制服感、动作友好面料、单一鲜明点缀色”，不把秀场造型原样复制给所有角色。
   - https://www.vogue.com/article/the-spring-2026-trend-report-a-season-of-uniform-dressing-rococo-flourishes-and-much-more
   - https://www.vogue.com/article/spring-color-trends-2026
2. Vogue 与 Allure 的 2026 美妆资料共同支持自然皮肤、柔焦/云朵肌理、柔和唇染与个体性；艳色只在角色性格或正式活动有剧情证据时使用。
   - https://www.vogue.com/article/blurred-skin-how-to
   - https://www.vogue.com/article/the-new-face-of-foundation
   - https://www.allure.com/story/makeup-trends-2026
3. Elle 与 Vogue 的 2026 发型资料支持低维护 bob/bixie、健康光泽棕发和与肤色协调的发色。系统将其作为可选词，不覆盖角色原生身份特征。
   - https://www.elle.com/beauty/hair/a71337517/summer-2026-hair-trends/
   - https://www.vogue.com/article/skin-tone-hair-trend
4. 2025–2026 美国私校真实着装手册支持海军蓝 blazer、白色 Oxford 衬衫、炭灰或海军蓝格纹下装，以及皮革 loafers/Oxfords/Mary Janes。系统据此约束东海岸私校线，避免把它生成夸张动漫校服。
   - https://covenantclassicalschool.org/wp-content/uploads/2025-26-Uniform-Guide.pdf
   - https://www.bshknights.org/editoruploads/files/2025-2026%20Upper%20School%20Uniform%20Guide.pdf

## 落地规则

- 市场先于趋势：先识别国家、城市/地区、年代、职业、阶层、年龄、场合，再选风格；不使用泛“海外风”。
- 每套 LOOK 必须明确：风格方向、上装、下装、外层、2–4 种具体面料/工艺、裁剪轮廓、主辅点缀色、鞋履、必要配饰、妆容和发型。
- 场景驱动换装：东海岸私校、洛杉矶特技执行、洛杉矶片场工作、正式社交、居家等必须拆成独立 LOOK；状态变体只改变伤病/污损，不冒充新服装。
- 一图一套服装：人物身份母版与每个 LOOK 均采用竖向 9:16 标准参考板；左半全身正面，右半从上到下为脸部正面、左侧、右侧。
- 所有人物提示词的最后一行必须逐字为：`真人风格，总体比例9：16 ，左侧二分之一为全身正面，右侧二分之一按照上中下分别为人物脸部特写正面，左侧，右侧。`
- 趋势词仅作方向证据。剧情、角色连续性、真实安全结构与可采购/可搭建性优先。

## 飞书资产表策略

沿用项目现有飞书多维表格关联和资产索引配置。本次不创建第二张资产表，也不改变现有表的身份；新的人物身份母版与多套 LOOK 继续使用稳定资产/变体 ID，避免重复资产谱系。
