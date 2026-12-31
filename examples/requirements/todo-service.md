# 待办事项服务（todo-service）

## 背景

团队需要一个轻量的待办事项后端服务，给一个简单的 Web 前端和一个命令行客户端共用。先做最小可用版本，不考虑多用户、权限与持久化数据库。

## 功能需求

1. 创建待办：`POST /api/todos`，请求体 `{"title": "...", "description": "..."}`。`title` 必填、去空格后长度 1–100；`description` 可选、最长 1000。创建成功返回 201，响应体包含 `id`（服务端生成的正整数）、`title`、`description`、`status`（新建为 `PENDING`）、`createdAt`（ISO 8601 字符串）。
2. 查询列表：`GET /api/todos`，可选查询参数 `status`（取值 `PENDING` / `IN_PROGRESS` / `DONE` / `CANCELLED`）。返回数组，按 `createdAt` 升序。`status` 取值非法时返回 400。
3. 查询单条：`GET /api/todos/{id}`，不存在返回 404。
4. 变更状态：`PATCH /api/todos/{id}/status`，请求体 `{"status": "..."}`。允许的流转：`PENDING → IN_PROGRESS`、`IN_PROGRESS → DONE`、`PENDING → CANCELLED`、`IN_PROGRESS → CANCELLED`。其他流转（如 `DONE → IN_PROGRESS`、`CANCELLED → PENDING`、同状态重复设置）一律 400，错误码 `INVALID_STATUS_TRANSITION`。`id` 不存在返回 404，错误码 `TODO_NOT_FOUND`。
5. 删除：`DELETE /api/todos/{id}`，成功返回 204；不存在返回 404。

## 错误响应格式

所有 4xx 响应统一为 `{"error": "<ERROR_CODE>", "message": "<人类可读说明>"}`，例如：

```json
{"error": "TODO_NOT_FOUND", "message": "todo 42 不存在"}
```

已定义的错误码：`TODO_NOT_FOUND`（404）、`INVALID_STATUS_TRANSITION`（400）、`INVALID_ARGUMENT`（400，参数校验失败或 status 取值非法）。

## 技术约束

- Java 17 + Spring Boot 3.x，Maven 构建，包名 `com.example.todo`。
- 数据存放在进程内存里即可（并发安全），本次不引入数据库；但需要给出 `todo` 表的目标 DDL，作为后续接入数据库的依据。
- 必须附带自动化测试，覆盖：创建成功、创建参数非法、列表按 status 过滤、状态流转成功、非法流转、查询不存在、删除成功、删除不存在。测试要能被 `mvn test` 直接跑通。
- 不引入任何外部中间件，服务可用 `mvn spring-boot:run` 启动在 8080 端口。

## 交付要求

给出可编译可测试的工程代码、接口契约说明、数据模型与 DDL，以及一份如实说明完成范围的交付报告。