#!/usr/bin/env node

// 测试格式化插件的脚本

const fs = require('fs');
const path = require('path');

// 创建测试文件
const testDir = path.join(__dirname, 'test-files');
if (!fs.existsSync(testDir)) {
    fs.mkdirSync(testDir, { recursive: true });
}

// 测试JSON文件（格式不正确）
const badJson = `{ "name" : "test", 
  "value":true}`;
fs.writeFileSync(path.join(testDir, 'test.json'), badJson);

// 测试YAML文件（格式不正确）
const badYaml = `name: test
value: true
  nested:
    key:value`;
fs.writeFileSync(path.join(testDir, 'test.yaml'), badYaml);

// 测试JS文件（格式不正确）
const badJs = `function test(){console.log('hello');return true;} 
const obj={a:1,b:2};`;
fs.writeFileSync(path.join(testDir, 'test.js'), badJs);

console.log('🧪 Created test files with formatting issues');

// 运行格式化插件
const { execSync } = require('child_process');
try {
    execSync(`node ./smart-formatter.cjs ${testDir}/*`, { 
        cwd: __dirname,
        stdio: 'inherit'
    });
    console.log('✅ Formatter test completed successfully');
} catch (error) {
    console.log('❌ Formatter test failed:', error.message);
}

// 清理测试文件
// fs.rmSync(testDir, { recursive: true, force: true });