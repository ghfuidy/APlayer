# Aplayer 开发规范

## 代码风格
- **Rust**: 使用 `cargo fmt` 格式化，遵循 Rust 2021 edition 规范
- **JavaScript/Solid.js**: 使用 Prettier 格式化，单引号，2空格缩进
- **Less**: 使用变量和mixin，避免重复样式

## 架构约束
- **前端状态管理**: 所有全局状态必须在 `stores/index.js` 中定义
- **Tauri命令**: 所有Rust后端功能必须通过 `#[tauri::command]` 暴露
- **文件访问**: 必须使用 Tauri 的安全文件系统API，禁止直接文件路径操作

## 错误处理
- **Rust命令**: 返回 `Result<T, String>`，错误信息必须用户友好
- **前端调用**: 必须处理 `invoke()` 的reject情况
- **日志记录**: 关键操作必须记录日志，使用 `log_message` 命令

## 测试要求
- **单元测试**: Rust代码必须有对应的单元测试
- **集成测试**: 新功能必须有vitest集成测试
- **手动测试**: UI交互复杂的功能需要标记[手动]测试用例