import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findExistingGroupMatches,
  clusterUngroupedTabs,
  categorizeQuarantineTabs,
  extractSuggestedDomainRules
} from '../src/shared/clustering.js';
import { runAiSemanticClustering } from '../src/shared/ai-client.js';

test('散落标签自动归回现有业务组：精准区分同局域网 IP 下不同端口服务 (n8n :5678 vs Grafana :3000)', () => {
  const tabGroups = [
    { id: 1, title: 'n8n', color: 'pink' },
    { id: 2, title: 'Grafana', color: 'purple' },
    { id: 3, title: 'Prometheus', color: 'red' }
  ];

  const groupedTabs = [
    { id: 10, groupId: 1, title: 'n8n Flow 1', url: 'http://192.168.1.10:5678/workflow/1' },
    { id: 11, groupId: 1, title: 'n8n Flow 2', url: 'http://192.168.1.10:5678/workflow/2' },
    { id: 20, groupId: 2, title: 'Grafana Dashboards', url: 'http://192.168.1.10:3000/dashboards' },
    { id: 21, groupId: 2, title: 'Grafana Alerting', url: 'http://192.168.1.10:3000/alerting' }
  ];

  const ungroupedTabs = [
    { id: 101, groupId: -1, title: '新开的 n8n 执行日志', url: 'http://192.168.1.10:5678/executions' },
    { id: 102, groupId: -1, title: 'Grafana Explore Logs', url: 'http://192.168.1.10:3000/explore' },
    { id: 103, groupId: -1, title: 'Prometheus PromQL Query Docs', url: 'https://prometheus.io/docs/prometheus/latest/querying/basics/' }
  ];

  const domainRules = [
    { id: 'r1', pattern: '*prometheus.io*', targetGroupTitle: 'Prometheus', enabled: true }
  ];

  const matches = findExistingGroupMatches({
    ungroupedTabs,
    tabGroups,
    allTabs: [...groupedTabs, ...ungroupedTabs],
    domainRules,
    quarantineGroupId: 99
  });

  assert.equal(matches.length, 3);
  assert.equal(matches.find((m) => m.tab.id === 101)?.targetGroup.title, 'n8n');
  assert.equal(matches.find((m) => m.tab.id === 102)?.targetGroup.title, 'Grafana');
  assert.equal(matches.find((m) => m.tab.id === 103)?.targetGroup.title, 'Prometheus');

  const extractedRules = extractSuggestedDomainRules(groupedTabs, tabGroups, 99);
  assert.equal(extractedRules.some((r) => r.pattern === '*192.168.1.10:5678*' && r.targetGroupTitle === 'n8n'), true);
  assert.equal(extractedRules.some((r) => r.pattern === '*192.168.1.10:3000*' && r.targetGroupTitle === 'Grafana'), true);
});

test('本地跨站主题聚类：自动将知乎、官网、搜索引擎中同主题网页聚合成簇，且不误吸无关网页', () => {
  const ungrouped = [
    { id: 1, title: 'Kubernetes 2026 集群部署要求与架构指南', url: 'https://kubernetes.io/docs/setup' },
    { id: 2, title: '知乎：生产环境自建 Kubernetes 集群部署经验', url: 'https://www.zhihu.com/question/999' },
    { id: 3, title: 'Bing 搜索：Kubernetes 集群部署 架构要求', url: 'https://cn.bing.com/search?q=Kubernetes+%E9%9B%86%E7%BE%A4%E9%83%A8%E7%BD%B2' },
    { id: 4, title: '秋季户外徒步露营自然景观路线攻略', url: 'https://www.mafengwo.cn/i/12345.html' },
    { id: 5, title: 'PostgreSQL 索引执行计划调优笔记', url: 'http://localhost:8888/notebooks/pg-tuning.ipynb' }
  ];

  const clusters = clusterUngroupedTabs({ tabs: ungrouped, minClusterSize: 3 });
  assert.equal(clusters.length, 1);
  assert.deepEqual(clusters[0].tabIds.sort((a, b) => a - b), [1, 2, 3]);
  assert.equal(clusters[0].categoryBadge, '跨站同主题');
});

test('可选 AI 语义聚类客户端：兼容 Markdown 代码块包裹的 JSON 响应并映射现有组', async () => {
  const sampleTabs = [
    { id: 21, title: 'TypeScript 5.8 Compiler Options Reference', url: 'https://www.typescriptlang.org/tsconfig' },
    { id: 22, title: 'TypeScript 类型体操实战指南', url: 'https://www.zhihu.com/question/888' }
  ];

  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [
        {
          message: {
            content: '```json\n{"clusters":[{"title":"TypeScript 专题","reason":"均为 TypeScript 编译与类型资料","matchExistingGroup":null,"color":"purple","tabIds":[21,22]}]}\n```'
          }
        }
      ]
    })
  });

  const clusters = await runAiSemanticClustering({
    tabs: sampleTabs,
    aiConfig: {
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-test'
    },
    existingGroupTitles: ['n8', '前端'],
    fetchImpl: fakeFetch
  });

  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].suggestedTitle, 'TypeScript 专题');
  assert.deepEqual(clusters[0].tabIds, [21, 22]);
});

test('倒排索引剪枝与指纹缓存零损校验：多簇混合场景下冷启动重算与缓存命中结果 100% 一致', () => {
  const mixedTabs = [
    { id: 1, title: 'Kubernetes 集群网络架构与安装要求', url: 'https://kubernetes.io/docs/concepts' },
    { id: 2, title: '知乎：Kubernetes 集群网络排查全攻略', url: 'https://www.zhihu.com/question/301' },
    { id: 3, title: 'Google 搜索：Kubernetes 集群网络 教程', url: 'https://www.google.com/search?q=Kubernetes+%E9%9B%86%E7%BE%A4%E7%BD%91%E7%BB%9C' },
    { id: 4, title: 'fluentui Button 组件文档', url: 'https://github.com/microsoft/fluentui/tree/master/packages/react-button' },
    { id: 5, title: 'fluentui Dialog Issues', url: 'https://github.com/microsoft/fluentui/issues/220' },
    { id: 6, title: 'fluentui Release Notes', url: 'https://github.com/microsoft/fluentui/releases' },
    { id: 7, title: '全国城际高铁时刻表查询', url: 'https://www.12306.cn/index/timetable' },
    { id: 8, title: 'Apple Watch 跑步机最大摄氧量校准说明', url: 'https://support.apple.com/zh-cn/vo2max' }
  ];

  // 第一次调用：冷计算（走倒排索引 + TypedArray 相似度累加）
  const coldClusters = clusterUngroupedTabs({ tabs: mixedTabs, minClusterSize: 3 });
  // 第二次调用：命中输入指纹缓存
  const warmClusters = clusterUngroupedTabs({ tabs: mixedTabs, minClusterSize: 3 });

  assert.equal(coldClusters.length, 2);
  assert.deepEqual(
    coldClusters.map((c) => c.tabIds.sort((a, b) => a - b)),
    [[1, 2, 3], [4, 5, 6]]
  );
  assert.deepEqual(
    warmClusters.map((c) => c.tabIds.sort((a, b) => a - b)),
    [[1, 2, 3], [4, 5, 6]]
  );
});

test('待清理多维分类聚合引擎：自动将匹配现有组、多区域 AWS 控制台、跨站主题、同站双页与残留搜索页归类到一起', () => {
  const tabGroups = [
    { id: 1, title: 'n8', color: 'pink' },
    { id: 99, title: '⏳ 待清理 (13)', color: 'orange' }
  ];

  const groupedTabs = [
    { id: 10, groupId: 1, title: 'n8n Workflow A', url: 'http://192.168.1.10:5678/workflow/a' },
    { id: 11, groupId: 1, title: 'n8n Workflow B', url: 'http://192.168.1.10:5678/workflow/b' }
  ];

  const mkMeta = (hours, isSearch = false, searchEngine = '') => ({
    idleMs: hours * 3_600_000,
    idleText: `${hours}小时前`,
    compactIdleText: `${hours}h`,
    heatLevel: hours >= 48 ? 'cold' : 'stale',
    isSearch,
    searchEngine
  });

  const reviewTabs = [
    // 1) 匹配现有受保护组 [n8]
    { id: 201, groupId: 99, title: 'n8n Executions', url: 'http://192.168.1.10:5678/executions', idleMeta: mkMeta(30) },
    // 2) 4 个跨子域名 AWS 控制台页（含标题完全无公共词的 Lightsail / Unauthorized / Sign-In）
    { id: 202, groupId: 99, title: 'SecurityGroup | EC2 | us-east-1', url: 'https://us-east-1.console.aws.amazon.com/ec2/home', idleMeta: mkMeta(80) },
    { id: 203, groupId: 99, title: 'Lightsail', url: 'https://us-west-2.console.aws.amazon.com/ls/webapp/home', idleMeta: mkMeta(60) },
    { id: 204, groupId: 99, title: 'Amazon Web Services Sign-In', url: 'https://signin.aws.amazon.com/signin', idleMeta: mkMeta(55) },
    { id: 205, groupId: 99, title: 'Unauthorized', url: 'https://ap-southeast-1.console.aws.amazon.com/ec2/v2/home', idleMeta: mkMeta(50) },
    // 3) 跨站同主题（官网 + 知乎 + 搜索引擎）
    { id: 206, groupId: 99, title: 'Kubernetes 集群监控部署指南', url: 'https://kubernetes.io/docs/tasks', idleMeta: mkMeta(45) },
    { id: 207, groupId: 99, title: '知乎：Kubernetes 集群监控实战经验', url: 'https://www.zhihu.com/question/999', idleMeta: mkMeta(42) },
    { id: 208, groupId: 99, title: 'Kubernetes 集群监控 - 搜索', url: 'https://cn.bing.com/search?q=Kubernetes+%E9%9B%86%E7%BE%A4%E7%9B%91%E6%8E%A7', idleMeta: mkMeta(10, true, 'Bing') },
    // 4) 同站点仅 2 个且标题无重合词的 DeepSeek 页面
    { id: 209, groupId: 99, title: 'API Billing Usage', url: 'https://platform.deepseek.com/usage', idleMeta: mkMeta(38) },
    { id: 210, groupId: 99, title: '官方首页入口', url: 'https://www.deepseek.com/', idleMeta: mkMeta(26) },
    // 5) 残留独立过期搜索结果页
    { id: 211, groupId: 99, title: '今日天气预报 - 百度搜索', url: 'https://www.baidu.com/s?wd=weather', idleMeta: mkMeta(8, true, '百度') },
    { id: 212, groupId: 99, title: 'json formatter - Google Search', url: 'https://www.google.com/search?q=json+formatter', idleMeta: mkMeta(5, true, 'Google') },
    // 6) 独立未归类单页
    { id: 213, groupId: 99, title: 'Apple Watch 最大摄氧量校准说明', url: 'https://support.apple.com/zh-cn/vo2max', idleMeta: mkMeta(25) }
  ];

  const allTabs = [...groupedTabs, ...reviewTabs];
  const res = categorizeQuarantineTabs({
    reviewTabs,
    tabGroups,
    allTabs,
    domainRules: [],
    quarantineGroupId: 99,
    aiClusters: []
  });

  // 100% 不丢页、不重复分区校验
  assert.equal(res.orderedTabIds.length, reviewTabs.length);
  assert.equal(new Set(res.orderedTabIds).size, reviewTabs.length);

  // 1. 验证匹配现有组 [n8]
  const n8Cat = res.categories.find((c) => c.kind === 'existing-group');
  assert.ok(n8Cat);
  assert.equal(n8Cat.existingGroupId, 1);
  assert.deepEqual(n8Cat.tabIds, [201]);

  // 2. 验证 4 个跨区域/登录页的 AWS 控制台全部聚合到同一个分类中
  const awsCat = res.categories.find((c) => c.tabIds.includes(202));
  assert.ok(awsCat);
  assert.ok(awsCat.title.includes('AWS'));
  assert.deepEqual([...awsCat.tabIds].sort((a, b) => a - b), [202, 203, 204, 205]);

  // 3. 验证跨站 K8s 主题（含关联搜索页 208）聚在同一类，没有把 208 误拆到残留搜索页
  const k8sCat = res.categories.find((c) => c.tabIds.includes(206));
  assert.ok(k8sCat);
  assert.deepEqual([...k8sCat.tabIds].sort((a, b) => a - b), [206, 207, 208]);

  // 4. 验证标题无重叠词的 2 个同站 DeepSeek 页面聚为同一类
  const dsCat = res.categories.find((c) => c.tabIds.includes(209));
  assert.ok(dsCat);
  assert.equal(dsCat.title, 'DeepSeek');
  assert.deepEqual([...dsCat.tabIds].sort((a, b) => a - b), [209, 210]);

  // 5. 验证独立残留搜索页聚为 [过期搜索页]
  const searchCat = res.categories.find((c) => c.kind === 'expired-search');
  assert.ok(searchCat);
  assert.deepEqual([...searchCat.tabIds].sort((a, b) => a - b), [211, 212]);

  // 6. 验证剩余单页兜底
  const looseCat = res.categories.find((c) => c.kind === 'other-loose');
  assert.ok(looseCat);
  assert.deepEqual(looseCat.tabIds, [213]);

  // 7. 验证缓存命中时能动态同步最新 idleMeta 引用
  const updatedReviewTabs = reviewTabs.map((t) =>
    t.id === 202 ? { ...t, idleMeta: mkMeta(99) } : t
  );
  const warmRes = categorizeQuarantineTabs({
    reviewTabs: updatedReviewTabs,
    tabGroups,
    allTabs,
    domainRules: [],
    quarantineGroupId: 99,
    aiClusters: []
  });
  const warmAws = warmRes.categories.find((c) => c.tabIds.includes(202));
  assert.equal(warmAws.oldestCompactIdle, '99h');

  // 8. 验证本地 file:// 页面按所在父目录名聚合（不再误提盘符或上层工作区目录名）
  const localFileTabs = [
    {
      id: 301,
      groupId: 99,
      title: '前端性能优化实验笔记',
      url: 'file:///D:/Workspace_Docs/%E7%AC%94%E8%AE%B0/perf_lab.html',
      idleMeta: mkMeta(500)
    },
    {
      id: 302,
      groupId: 99,
      title: '组件架构设计复盘清单',
      url: 'file:///D:/Workspace_Docs/%E7%AC%94%E8%AE%B0/arch_notes.html',
      idleMeta: mkMeta(312)
    }
  ];
  const localRes = categorizeQuarantineTabs({
    reviewTabs: localFileTabs,
    tabGroups: [],
    allTabs: localFileTabs,
    domainRules: [],
    quarantineGroupId: 99
  });
  assert.equal(localRes.categories.length, 1);
  assert.equal(localRes.categories[0].title, '笔记');
  assert.ok(localRes.categories[0].badge.includes('本地文档'));
});
