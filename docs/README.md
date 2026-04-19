# 领域知识管理

本目录包含Aplayer项目的领域特定知识，供多agent工作流使用。

## 文件说明

- **development-guidelines.md**: 开发规范，包含代码风格、架构约束、错误处理等
- **design-documentation-standards.md**: 设计文档规范，包含文档结构和维护要求

## 使用方式

这些文件通过 `{file:...}` 语法在agent prompts中自动加载：
- Architect agent: 加载设计文档规范 + 开发规范  
- Developer agent: 加载开发规范
- Tester agent: 加载设计文档规范 + 开发规范

## 维护建议

1. **保持最新**: 当项目规范变更时，及时更新这些文件
2. **具体明确**: 规范应该具体、可执行，避免模糊描述
3. **版本控制**: 这些文件应该纳入git版本控制
4. **团队共识**: 规范内容应该得到团队一致认可

## 扩展领域知识

如果需要添加新的领域知识文件：
1. 在 `docs/` 目录下创建新文件（如 `security-guidelines.md`）
2. 在相应的agent prompt文件中添加 `{file:../../docs/新文件名.md}`
3. 确保文件路径相对于 `.opencode/prompts/agents/` 目录正确