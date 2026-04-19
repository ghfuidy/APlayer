#!/usr/bin/env node

// 智能格式化插件 - 使用Node.js实现，避免外部依赖问题

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

// 获取传入的文件列表
const files = process.argv.slice(2);

if (files.length === 0) {
    console.log('No files to format');
    process.exit(0);
}

const formattedFiles = [];
const warnings = [];

// 检查是否可以使用prettier（项目本地或全局）
function canUsePrettier() {
    try {
        // 尝试使用项目本地的prettier
        const projectPrettier = path.join(process.cwd(), 'node_modules', '.bin', 'prettier');
        if (fs.existsSync(projectPrettier)) {
            return projectPrettier;
        }
        
        // 尝试使用全局prettier
        execSync('prettier --version', { stdio: 'ignore' });
        return 'prettier';
    } catch (error) {
        return null;
    }
}

// 简单的JSON格式化（内置）
function formatJsonFile(filePath) {
    try {
        const content = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(content);
        const formatted = JSON.stringify(parsed, null, 2) + '\n';
        if (content !== formatted) {
            fs.writeFileSync(filePath, formatted);
            return true;
        }
    } catch (error) {
        warnings.push(`Failed to format JSON file ${filePath}: ${error.message}`);
    }
    return false;
}

// 简单的YAML格式化（基础缩进）
function formatYamlFile(filePath) {
    try {
        const content = fs.readFileSync(filePath, 'utf8');
        // 基础YAML格式化：确保一致的缩进和空行
        let lines = content.split('\n');
        let formattedLines = [];
        let inBlock = false;
        
        for (let line of lines) {
            // 移除尾部空格
            line = line.replace(/\s+$/, '');
            if (line.trim() === '') {
                // 保持合理的空行
                if (formattedLines.length > 0 && formattedLines[formattedLines.length - 1] !== '') {
                    formattedLines.push('');
                }
            } else {
                formattedLines.push(line);
            }
        }
        
        // 移除末尾空行
        while (formattedLines.length > 0 && formattedLines[formattedLines.length - 1] === '') {
            formattedLines.pop();
        }
        
        const formatted = formattedLines.join('\n') + '\n';
        if (content !== formatted) {
            fs.writeFileSync(filePath, formatted);
            return true;
        }
    } catch (error) {
        warnings.push(`Failed to format YAML file ${filePath}: ${error.message}`);
    }
    return false;
}

// 检查文件是否需要格式化
function needsFormatting(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const prettierPath = canUsePrettier();
    
    if (prettierPath) {
        try {
            // 使用prettier检查
            const result = execSync(`${prettierPath} --check "${filePath}"`, { 
                stdio: 'pipe',
                encoding: 'utf8'
            });
            return result.includes('Code style issues found');
        } catch (error) {
            // 如果prettier检查失败，假设需要格式化
            return true;
        }
    } else {
        // 没有prettier，使用内置格式化器
        if (ext === '.json') {
            return true; // 总是尝试格式化JSON
        } else if (ext === '.yaml' || ext === '.yml') {
            return true; // 总是尝试格式化YAML
        }
        return false;
    }
}

// 格式化文件
function formatFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const prettierPath = canUsePrettier();
    
    if (prettierPath && ['.js', '.jsx', '.ts', '.tsx', '.json', '.yaml', '.yml'].includes(ext)) {
        try {
            execSync(`${prettierPath} --write "${filePath}"`, { stdio: 'ignore' });
            return true;
        } catch (error) {
            warnings.push(`Failed to format ${filePath} with Prettier: ${error.message}`);
            return false;
        }
    } else if (ext === '.json') {
        return formatJsonFile(filePath);
    } else if (ext === '.yaml' || ext === '.yml') {
        return formatYamlFile(filePath);
    } else if (ext === '.java') {
        // Java格式化需要google-java-format，如果没有则跳过
        warnings.push(`Java formatting requires google-java-format. Skipping ${filePath}`);
        return false;
    }
    
    return false;
}

// 处理每个文件
for (const file of files) {
    if (!fs.existsSync(file)) continue;
    
    const ext = path.extname(file).toLowerCase();
    if (!['.java', '.js', '.jsx', '.ts', '.tsx', '.json', '.yaml', '.yml'].includes(ext)) {
        continue;
    }
    
    if (needsFormatting(file)) {
        if (formatFile(file)) {
            formattedFiles.push(file);
        }
    }
}

// 输出结果
if (formattedFiles.length > 0) {
    console.log(`🔧 Auto-formatted ${formattedFiles.length} file(s):`);
    formattedFiles.forEach(file => {
        console.log(`  - ${file}`);
    });
    console.log('');
}

if (warnings.length > 0) {
    console.log('⚠️  Format warnings:');
    warnings.forEach(warning => {
        console.log(`  - ${warning}`);
    });
    console.log('');
}

console.log('✅ Smart formatter completed successfully');