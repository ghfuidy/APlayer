#!/bin/bash

# 安装格式化工具依赖

set -e

echo "🔧 Installing formatter dependencies..."

# 检查npm是否可用
if ! command -v npm &> /dev/null; then
    echo "❌ npm not found. Please install Node.js first."
    exit 1
fi

# 在项目根目录安装prettier（作为dev依赖）
cd /mnt/d/Code/Rust/Aplayer

# 安装prettier及相关插件
npm install --save-dev prettier @prettier/plugin-java

# 对于Java格式化，尝试安装google-java-format
# 注意：google-java-format需要Java环境
if command -v java &> /dev/null; then
    echo "✅ Java detected, google-java-format can be used if installed separately"
    echo "💡 To install google-java-format:"
    echo "   - Download from: https://github.com/google/google-java-format"
    echo "   - Or use: npm install -g google-java-format (if available)"
else
    echo "⚠️  Java not detected, Java formatting will be skipped"
fi

echo "✅ Formatter dependencies installation completed"