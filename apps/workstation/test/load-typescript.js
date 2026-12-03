import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

// 使用项目已有的 TypeScript 编译器加载纯逻辑，不依赖 DOM、测试框架或新增构建产物。
// 运行时 JS 依赖相对于源文件解析，既支持 @assistflow/shared，也支持已存在的 .js 模块。
export async function loadTypeScript(sourceUrl) {
  const source = readFileSync(sourceUrl, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    fileName: sourceUrl.pathname,
  });
  const require = createRequire(sourceUrl);
  let output = outputText;
  const imports = ts.preProcessFile(output).importedFiles.sort((a, b) => b.pos - a.pos);
  for (const item of imports) {
    const specifier = item.fileName;
    if (specifier.startsWith('node:')) continue;
    const resolved = pathToFileURL(require.resolve(specifier)).href;
    // preProcessFile 的 pos 指向引号，end 仍按 specifier 的长度计算。
    output = output.slice(0, item.pos + 1) + resolved + output.slice(item.end + 1);
  }
  return import(`data:text/javascript;base64,${Buffer.from(output).toString('base64')}`);
}
