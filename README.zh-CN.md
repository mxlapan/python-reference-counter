## Python 引用计数器 (Python Reference Counter)

[English](./README.md) | **简体中文**

一个轻量级的 CodeLens 扩展，在 Python 函数 / 方法 / 类的定义上方显示它在工作区中被引用的次数（类似 PyCharm）。点击即可打开内置的引用面板跳转。

![在 Python 类和函数定义上方显示的引用次数](images/demo.png)

### ✨ 功能特性
* 统计函数、方法和类的引用次数，支持 `.py` 文件和 Jupyter Notebook 单元格
* 符号来自语言服务器的文档符号；没有语言服务器时退回到正则扫描
* 只统计真正的使用位置：重复项、定义本身和 `import` 行都不计入（打开 `countImports` 可以把导入也算上）
* `__init__`、`__str__` 这类魔术方法不显示计数，因为它们由解释器隐式调用
* CodeLens 滚动到可见区域时才查询，计数按符号缓存。打字时屏幕上保留原来的数字，停下来后再刷新
* 保存文件后，会重新核对其他可见文件的计数；不可见的文件等再次显示时再核对
* 不依赖 Pylance：任何提供文档符号和引用的 Python 语言服务器都可以。如果没有语言服务器响应，会建议安装官方 Python 扩展
* 可以只统计类、只统计函数/方法，或两者都统计
* 可以隐藏引用数为零的 CodeLens
* 界面支持英文和简体中文

### ⚙️ 设置项
所有设置都在 `pythonReferenceCounter` 命名空间下：

| 设置项 | 类型 | 默认值 | 说明 |
|--------|------|--------|------|
| `pythonReferenceCounter.showZeroReferences` | boolean | `true` | 引用数为零时也显示 CodeLens |
| `pythonReferenceCounter.enableFor` | enum | `both` | 为哪些符号显示 CodeLens：`both`（两者）、`classes`（仅类）、`functions`（函数和方法） |
| `pythonReferenceCounter.countImports` | boolean | `false` | 是否把 `import` 语句算作引用。语言服务器会把 `from module import name` 里的名字当作一次引用，导致每个跨文件使用的符号都多算一次；默认关闭，让数字只反映真正的使用位置 |
| `pythonReferenceCounter.enableFallbackWorkspaceScan` | boolean | `true` | **仅**在没有 Python 语言服务器响应时使用（未安装，或几分钟内都没有响应）：用纯文本扫描工作区的 `.py` 文件来估算引用数。速度较慢，可能多算；只要语言服务器在返回结果，就不会运行 |

### 📦 环境要求
* VS Code >= 1.74.0
* **推荐：** 安装一个 Python 语言服务器，例如官方 [Python](https://marketplace.visualstudio.com/items?itemName=ms-python.python) 扩展自带的 Pylance。本扩展通过 `vscode.executeDocumentSymbolProvider` / `vscode.executeReferenceProvider` 从它那里读取符号和引用，计数准确、速度快都靠它。
* 没有语言服务器时扩展也能用，只是会降级：用正则扫描查找定义，用可选的工作区文本扫描估算计数（更慢，也没那么准）。

### 🚀 使用方法
1. 安装本扩展
2. 打开一个 Python 文件
3. 把函数或类滚动到可见区域，上方会出现类似 `3 个引用` 的 CodeLens
4. 点击它打开引用面板
5. 在 设置 > 扩展 > Python Reference Counter 中调整行为

语言服务器还在建立索引时，CodeLens 会先显示 `…`，计数就绪后再显示数字。

### 🧠 工作原理（简述）
1. 提供阶段：`vscode.executeDocumentSymbolProvider` 列出文件中的类、函数和方法。没有语言服务器响应时改用正则扫描。每个符号对应一个 CodeLens。
2. 解析阶段：CodeLens 可见时，`vscode.executeReferenceProvider` 返回它的引用（同时最多 6 个查询），再去掉重复项、定义本身和 `import` 行。
3. 计数按符号（如 `Order.total`）缓存，修改一个函数不会让整个文件的计数失效。服务器还在建立索引时得到的计数，会在索引完成后重新核对。
4. 工作区文本扫描**仅**在没有语言服务器响应时运行。它直接读取文件内容，不会在编辑器里打开文件，结果会一直复用到有 `.py` 文件发生变化。

### 📌 限制 / 说明
* 仅静态分析，无法识别通过 `getattr`、反射、元编程产生的动态调用
* 兜底文本扫描按名称匹配标识符（会跳过字符串和注释），同名但无关的符号也会算进去；方法只统计 `obj.method` 形式的属性访问
* 单独成行的装饰器不影响检测；跨多行的 `def(...)` 签名按第一行匹配

### 🗒️ 更新日志
见 [CHANGELOG.zh-CN.md](./CHANGELOG.zh-CN.md)（英文版：[CHANGELOG.md](./CHANGELOG.md)）。

### 🤝 参与贡献
欢迎提交 Issue 和 PR：在 Issue 里描述改进建议或不准确的地方，最好附上最小复现示例。

### 🧪 测试
`npm test` 会先（通过 `pretest`）编译并运行 lint，然后运行 VS Code 集成测试：
```bash
npm install
npm test
```
> 注意：有其他 VS Code 实例在运行时，测试运行器无法启动，请先关闭。

### 许可证
MIT

祝编码愉快！🎉
