# 多Agent协作工作流配置

本目录包含了完整的端到端软件交付流程的多Agent配置，基于OpenCode框架。

## 目录结构

```
.opencode/
├── opencode.json          # 主配置文件，定义所有agents和provider
├── docs/                  # 领域知识目录（被agents自动加载）
│   ├── domain-knowledge/  # 静态规范文件
│   │   ├── development-guidelines.md      # 开发规范
│   │   └── design-documentation-standards.md  # 设计文档规范
│   └── project-context/   # 动态上下文文件（由commander生成）
│       ├── current-requirements.md        # 当前需求上下文
│       └── active-design-decisions.md     # 活跃设计决策
└── prompts/
    └── agents/
        ├── commander.txt  # 主指挥官Agent（从~/.config/opencode复制）
        ├── architect.txt  # 架构师Agent
        ├── developer.txt  # 开发工程师Agent  
        ├── devops.txt     # DevOps工程师Agent
        └── tester.txt     # 测试工程师Agent
```

### Agent角色说明

### Commander (指挥官)
- **模式**: primary
- **职责**: 协调整个E2E交付流程，维护状态机，执行人工审核门禁
- **工作流**: INIT → DESIGN → WAIT_APPROVAL → CODING → WAIT_PACKAGE → DEPLOYING → TESTING → COMPLETED
- **智能审批**: 初次设计需要人工审批，设计修正（bug修复）可自动批准

### Architect (架构师)  
- **模式**: worker
- **职责**: 创建三个必需的设计文档
  - `docs/{需求title}/架构方案.md`
  - `docs/{需求title}/代码实施方案.md` 
  - `docs/{需求title}/接口级测试用例.md`
- **智能修改**: 支持精准定位修改点，仅修改相关部分，保持文档一致性
- **自动版本控制**: 每次设计文档变更后自动执行git提交

### Developer (开发工程师)
- **模式**: worker  
- **职责**: 根据设计方案实现代码，提交到feature分支
- **问题分析**: 能够区分代码实现问题和设计规范冲突，并提供相应的处理建议

### DevOps (运维工程师)
- **模式**: worker
- **职责**: 在指定环境中部署应用程序，验证部署成功

### Tester (测试工程师)
- **模式**: worker
- **职责**: 执行接口级测试，验证功能正确性
- **智能用例分类**: 自动识别[自动]和[手动]标记的测试用例，只执行自动化测试
- **问题分类报告**: 区分代码实现问题和设计规范冲突，提供针对性的修复建议

## 使用方法

1. **初始化项目**: 确保在 `/mnt/d/Code/Rust/Aplayer/` 目录下
2. **配置认证**: 运行 `opencode auth login` 或设置相应的API密钥环境变量
3. **启动工作流**: 
   ```bash
   opencode --config .opencode/opencode.json
   ```
4. **提供需求**: 向commander描述你的需求，包括：
   - 需求文档或详细描述
   - git commit message前缀

## 工作流特点

- **严格的状态机**: 不允许跳过任何步骤
- **人工审核门禁**: 设计和部署阶段需要人工确认
- **上下文传递**: 每个步骤的产出作为下一步的输入
- **错误处理**: 任何步骤失败都会提示用户介入
- **Tauri v2兼容**: 所有Agent都了解Tauri v2 + Solid.js + Rust项目架构

## 注意事项

- **不要直接修改** `~/.config/opencode/` 目录下的文件
- 所有修改都应该在这个 `.opencode/` 目录中进行
- 确保有足够的权限访问项目文件和执行git操作
- 部署和测试阶段需要用户提供环境信息和构建产物

## 自动格式化插件

本配置包含智能自动格式化插件，支持以下文件类型：
- **Java files** (`.java`) - 需要 `google-java-format` 工具
- **JavaScript/TypeScript files** (`.js`, `.jsx`, `.ts`, `.tsx`) - 使用 Prettier
- **JSON files** (`.json`) - 使用内置格式化器或 Prettier
- **YAML files** (`.yaml`, `.yml`) - 使用内置格式化器或 Prettier

### 插件特性
- **自动触发**: 在文件保存或编辑后自动运行
- **智能检测**: 自动检测是否安装了 Prettier，如果没有则使用内置格式化器
- **问题报告**: 格式化后会报告哪些文件被修改以及任何警告
- **无依赖**: 内置格式化器确保基本功能可用，即使没有安装外部工具

### 安装额外工具（可选）
如果需要更好的格式化效果，可以安装额外工具：

```bash
# 安装 Prettier（推荐）
cd /mnt/d/Code/Rust/Aplayer
npm install --save-dev prettier

# 安装 Java 格式化工具（如果需要处理Java文件）
# 下载 google-java-format: https://github.com/google/google-java-format
```

### 配置文件
- `.prettierrc`: Prettier 配置
- `.prettierignore`: 忽略格式化的文件模式

## 文件来源

- `commander.txt`: 从 `~/.config/opencode/prompts/agents/commander.txt` 复制
- 其他Agent文件: 根据commander的要求全新创建
- `opencode.json`: 基于原配置扩展，添加了四个worker agents