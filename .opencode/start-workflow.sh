#!/bin/bash

# 多Agent协作工作流启动脚本
# 用于在Aplayer项目中启动端到端软件交付流程

set -e

PROJECT_DIR="/mnt/d/Code/Rust/Aplayer"
OPENCODE_CONFIG="$PROJECT_DIR/.opencode/opencode.json"

echo "🚀 启动多Agent协作工作流..."
echo "📁 项目目录: $PROJECT_DIR"
echo "⚙️  配置文件: $OPENCODE_CONFIG"
echo ""

# 检查opencode是否已安装
if ! command -v opencode &> /dev/null; then
    echo "❌ 错误: opencode 未安装"
    echo "请先运行: npm install -g opencode-ai@latest"
    exit 1
fi

# 检查认证状态
echo "🔍 检查OpenCode认证状态..."
if ! opencode auth list | grep -q "MiMo"; then
    echo "⚠️  警告: MiMo provider未配置认证"
    echo "请确保已设置 MiMo API 密钥或运行 'opencode auth login'"
    echo ""
fi

# 检查格式化工具
echo "🔧 检查格式化工具..."
if ! command -v prettier &> /dev/null; then
    echo "💡 提示: 项目包含自动格式化插件"
    echo "   - 基础格式化（JSON/YAML）已内置"
    echo "   - 如需更好的JS/TS格式化效果，请运行:"
    echo "     npm install --save-dev prettier"
    echo "   - 如需Java格式化，请安装 google-java-format"
    echo ""
fi

# 检查项目目录是否存在
if [ ! -d "$PROJECT_DIR" ]; then
    echo "❌ 错误: 项目目录不存在"
    echo "请确保在正确的项目目录中运行此脚本"
    exit 1
fi

# 检查领域知识文件
if [ ! -f "$PROJECT_DIR/.opencode/docs/domain-knowledge/development-guidelines.md" ] || [ ! -f "$PROJECT_DIR/.opencode/docs/domain-knowledge/design-documentation-standards.md" ]; then
    echo "⚠️  提示: 领域知识文件缺失"
    echo "   多agent工作流依赖 .opencode/docs/domain-knowledge/ 目录下的规范文件"
    echo "   请确保以下文件存在:"
    echo "   - .opencode/docs/domain-knowledge/development-guidelines.md"
    echo "   - .opencode/docs/domain-knowledge/design-documentation-standards.md"
    echo ""
fi

# 切换到项目目录
cd "$PROJECT_DIR"

# 启动OpenCode
echo "🔄 启动OpenCode多Agent工作流..."
echo "💡 提示: 在OpenCode界面中，向commander描述你的需求"
echo "📋 需求必须包含: 1) 需求文档/描述, 2) git commit message前缀"
echo ""

opencode --config "$OPENCODE_CONFIG"

echo "✅ 工作流已启动！"