// 测试用：模拟下载管理类扩展——每个下载都按 Chrome 给出的默认文件名重新指定一次（会盖掉其他扩展指定的文件名）
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  suggest({ filename: item.filename, conflictAction: 'uniquify' });
});
