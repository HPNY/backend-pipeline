# 实现计划与文件清单

## 2. 文件清单

| 路径 | 职责 | 对应端点 | 依赖 |
| --- | --- | --- | --- |
| src/A.java | 接口层 | POST /api/v1/orders | 无 |
| src/B.java | 服务层 | GET /api/v1/orders | A |
| src/C.java | 数据层 | GET /api/v1/orders/{orderNo} | B |

## 3. 任务拓扑

批次一：A；批次二：B；批次三：C。

## 4. 风险与回滚

- 回滚：关闭下单开关。
