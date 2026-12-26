// 打成一个文件的连接程序从这里开始（scripts/build-connect.mjs），Hob 在 /connect.mjs 提供下载。文件工具在同一个文件里，另起一个进程跑。
if (process.argv[2] === "--tools") await import("../sandbox/tools.ts");
else if (process.argv[2] === "--serve") (await import("./agent.ts")).serveStdio();
else await (await import("./cli-connect.ts")).connectMain(process.argv.slice(2));
export {};
