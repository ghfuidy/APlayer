#!/bin/bash

# OpenCode格式化插件
# 自动格式化Java, JavaScript, JSON, YAML文件并报告问题

set -e

# 获取传入的文件列表
FILES=("$@")

if [ ${#FILES[@]} -eq 0 ]; then
    echo "No files to format"
    exit 0
fi

# 检查必要的格式化工具是否安装
check_tool() {
    if ! command -v "$1" &> /dev/null; then
        echo "❌ Warning: $1 not installed. Skipping $2 files."
        return 1
    fi
    return 0
}

# 格式化结果汇总
FORMAT_ISSUES=()
FORMATTED_COUNT=0

# 处理每个文件
for file in "${FILES[@]}"; do
    if [ ! -f "$file" ]; then
        continue
    fi
    
    case "$file" in
        *.java)
            if check_tool "google-java-format" "Java"; then
                # 检查是否需要格式化（先dry-run）
                if ! google-java-format --dry-run "$file" > /dev/null 2>&1; then
                    # 需要格式化，执行格式化
                    google-java-format -i "$file"
                    FORMAT_ISSUES+=("Formatted Java file: $file")
                    ((FORMATTED_COUNT++))
                fi
            fi
            ;;
        *.js|*.jsx|*.ts|*.tsx)
            if check_tool "prettier" "JavaScript/TypeScript"; then
                # 检查是否需要格式化
                if ! prettier --check "$file" > /dev/null 2>&1; then
                    # 执行格式化
                    prettier --write "$file"
                    FORMAT_ISSUES+=("Formatted JS/TS file: $file")
                    ((FORMATTED_COUNT++))
                fi
            fi
            ;;
        *.json)
            if check_tool "prettier" "JSON"; then
                if ! prettier --check "$file" > /dev/null 2>&1; then
                    prettier --write "$file"
                    FORMAT_ISSUES+=("Formatted JSON file: $file")
                    ((FORMATTED_COUNT++))
                fi
            fi
            ;;
        *.yaml|*.yml)
            if check_tool "prettier" "YAML"; then
                if ! prettier --check "$file" > /dev/null 2>&1; then
                    prettier --write "$file"
                    FORMAT_ISSUES+=("Formatted YAML file: $file")
                    ((FORMATTED_COUNT++))
                fi
            fi
            ;;
    esac
done

# 输出格式化结果
if [ $FORMATTED_COUNT -gt 0 ]; then
    echo "🔧 Auto-formatted $FORMATTED_COUNT file(s):"
    for issue in "${FORMAT_ISSUES[@]}"; do
        echo "  - $issue"
    done
    echo ""
fi

echo "✅ Format plugin completed successfully"