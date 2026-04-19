#!/bin/bash

# 测试动态上下文加载功能

echo "🔍 测试动态上下文加载..."

# 检查领域知识文件是否存在
if [ -f ".opencode/docs/domain-knowledge/development-guidelines.md" ]; then
    echo "✅ 开发规范文件存在"
else
    echo "❌ 开发规范文件缺失"
    exit 1
fi

if [ -f ".opencode/docs/domain-knowledge/design-documentation-standards.md" ]; then
    echo "✅ 设计文档规范文件存在"
else
    echo "❌ 设计文档规范文件缺失"
    exit 1
fi

# 检查agent prompts中的引用路径是否正确
if grep -q "{file:../docs/domain-knowledge/" .opencode/prompts/agents/architect.txt; then
    echo "✅ Architect agent 引用路径正确"
else
    echo "❌ Architect agent 引用路径错误"
    exit 1
fi

if grep -q "{file:../docs/domain-knowledge/" .opencode/prompts/agents/developer.txt; then
    echo "✅ Developer agent 引用路径正确"
else
    echo "❌ Developer agent 引用路径错误"
    exit 1
fi

if grep -q "{file:../docs/domain-knowledge/" .opencode/prompts/agents/tester.txt; then
    echo "✅ Tester agent 引用路径正确"
else
    echo "❌ Tester agent 引用路径错误"
    exit 1
fi

echo "🎉 动态上下文加载配置验证通过！"
echo ""
echo "当OpenCode启动agents时，会自动加载这些领域知识文件。"
echo "如果文件不存在，OpenCode会优雅地忽略引用，不会报错。"