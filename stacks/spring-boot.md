# Spring Boot 3 栈规范

> 本文件原样注入每个阶段的 Agent 提示词第 3 节「技术栈约定」，是必须照做的工程约定，不是选型介绍。
> 上游产物与本文冲突时，以本文为准，并在该产物里记一条差异说明。

## 版本基线

| 项 | 基线版本 | 依赖坐标 / 校验命令 | 约束 |
| --- | --- | --- | --- |
| JDK | 17 | `mvn -v` 输出 Java 17 | 语言级别 17，禁止 18+ 预览特性 |
| Spring Boot | 3.3.4 | `org.springframework.boot:spring-boot-starter-parent:3.3.4` | Jakarta EE 10、Spring Framework 6 |
| 构建工具 | Maven 3.9.9 | `mvn -v` | 单模块 `pom.xml`，不使用 Gradle |
| ORM | MyBatis-Plus 3.5.7 | `com.baomidou:mybatis-plus-spring-boot3-starter:3.5.7` | 必须用 boot3 starter，禁止用 mybatis-plus-boot-starter |
| 数据库 | MySQL 8.0.36 | `com.mysql:mysql-connector-j:8.4.0` | InnoDB、utf8mb4、时区 Asia/Shanghai |
| 代码简化 | Lombok 1.18.34 | `org.projectlombok:lombok`（optional） | 只用 `@Getter` `@Setter` `@Builder` `@Slf4j` |
| 参数校验 | spring-boot-starter-validation | `org.springframework.boot:spring-boot-starter-validation` | jakarta.validation 3.0，禁止 javax.* |
| 测试 | spring-boot-starter-test | 内含 JUnit 5.10、AssertJ 3.25、Mockito 5.11 | 不引 JUnit 4，断言统一用 AssertJ |

`pom.xml` 完整骨架（把 `{project}` 换成项目名，例如 `order-center`）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>3.3.4</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>{project}</artifactId>
    <version>1.0.0</version>

    <properties>
        <java.version>17</java.version>
        <mybatis-plus.version>3.5.7</mybatis-plus.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-web</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-validation</artifactId>
        </dependency>

        <dependency>
            <groupId>com.baomidou</groupId>
            <artifactId>mybatis-plus-spring-boot3-starter</artifactId>
            <version>${mybatis-plus.version}</version>
        </dependency>
        <dependency>
            <groupId>com.mysql</groupId>
            <artifactId>mysql-connector-j</artifactId>
            <scope>runtime</scope>
        </dependency>

        <dependency>
            <groupId>org.projectlombok</groupId>
            <artifactId>lombok</artifactId>
            <optional>true</optional>
        </dependency>

        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-test</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
                <configuration>
                    <excludes>
                        <exclude>
                            <groupId>org.projectlombok</groupId>
                            <artifactId>lombok</artifactId>
                        </exclude>
                    </excludes>
                </configuration>
            </plugin>
        </plugins>
    </build>
</project>
```

## 目录结构

单模块工程，根包 `com.example.{project}`，包名全小写、不含连字符。

```text
com.example.{project}
├── {Project}Application.java        启动类：@SpringBootApplication + @MapperScan
├── controller/                      接收 HTTP 请求、校验入参、组装 Result
├── service/                         用例接口，方法名描述业务动作
│   └── impl/                        用例实现，写操作在此标 @Transactional
├── repository/                      Mapper 接口与自定义 SQL（XML 同包 resources/mapper）
├── entity/                          表映射对象，字段与列一一对应
├── dto/                             入参对象，承载校验注解
├── query/                           列表查询条件，继承 PageQuery
├── vo/                              出参对象，含 Result / PageResult / Code
├── exception/                       业务异常、错误码枚举、全局异常处理器
├── config/                          插件、拦截器、过滤器、JSON 配置
└── util/                            无状态工具类（ID、时间、脱敏、traceId）
```

| 包 | 职责 | 可以依赖 | 禁止依赖 |
| --- | --- | --- | --- |
| controller | 协议适配：路径、参数绑定、状态码、Result 包装 | service、dto、query、vo | repository、entity、Mapper、XML |
| service | 用例编排、事务边界、领域规则校验 | repository、entity、dto、query、vo、exception | controller |
| service/impl | 具体实现，写方法标 `@Transactional(rollbackFor = Exception.class)`；若方法内需要调用外部 HTTP，先把外部调用移到事务边界外（先取外部结果，再开事务落库），或用 `TransactionTemplate` 圈住落库段 | 同 service | 把 entity 直接返回给 controller |
| repository | Mapper 接口、批量与复杂查询 SQL | entity、query | service、controller、dto |
| entity | 表映射，只做数据载体 | 无（仅 MyBatis-Plus 注解） | service、controller、repository |
| dto | 入参与校验注解 | jakarta.validation | entity、repository、Mapper |
| query | 查询条件与分页参数 | 无 | entity、repository |
| vo | 出参对象、统一响应、分页结果 | 无 | entity（禁止把 entity 塞进 VO 字段） |
| exception | 错误码、业务异常、全局兜底 | vo、util | controller、service |
| config | 拦截器、插件、过滤器、序列化配置 | 全部包 | 业务判断 |
| util | 无状态工具方法 | 无 | Spring 容器、业务包 |

## 分层依赖规则

调用方向单向向下，禁止反向与跨层：

```text
controller ──> service ──> repository ──> entity
     │            │             │
     └── dto/query/vo        entity/query
```

| 规则 | 判定方式 | 违规写法 |
| --- | --- | --- |
| controller 只能依赖 service | 看 controller 的 import 与字段 | `private final OrderMapper orderMapper;` |
| 禁止 controller 直接依赖 repository | 看 controller 构造参数 | `@Resource private OrderMapper orderMapper;` |
| 禁止 entity 出现在 controller 返回值 | 看方法返回类型与 Result 泛型 | `Result<Order> detail(...)` |
| controller 返回值必须是 VO 或 Result<VO> | 看泛型参数 | `Result<List<OrderItem>> page(...)` |
| service 出参用 VO，entity 不离开 service 层 | 看 service 接口签名 | `List<Order> list(OrderQuery q);` |
| repository 只与 entity/query 打交道 | 看 Mapper 方法签名 | `List<OrderVO> selectVo();` |
| 跨层取数必须在 service 内完成转换 | 看是否存在 controller 内的 assembler | controller 里 `new OrderVO()` 逐字段拷贝 |

## 命名约定

| 对象 | 规则 | 正例 | 反例 |
| --- | --- | --- | --- |
| 类名 | UpperCamelCase，按职责结尾 | `OrderController` `OrderServiceImpl` `OrderMapper` | `orderController` `OrderMgr` |
| 方法名 | lowerCamelCase，动词开头 | `createOrder` `pageOrders` `changeStatus` | `CreateOrder` `orderList` |
| 表名 | snake_case、单数业务名、避开保留字 | `order_info` `user_account` `inventory` | `OrderInfo` `order` `user` |
| 实体字段 | lowerCamelCase，金额 `xxxAmount`，时间 `xxxAt` | `totalAmount` `createdAt` | `total_amount` `createTime` |
| 数据库列 | snake_case，与实体字段驼峰对应 | `total_amount` `created_at` | `totalAmount` |
| 常量 | 全大写 + 下划线，状态优先用枚举 | `OrderStatus.PAID` | `ORDER_STATUS_3` |
| 异常类 | `XxxException`，业务异常统一 `BizException` | `BizException(ErrorCode.ORDER_NOT_FOUND)` | `throw new RuntimeException()` |
| REST 路径 | kebab-case、复数资源、动作用 HTTP 方法表达 | `/api/v1/order-items` | `/api/v1/getOrderItems` |
| 请求参数 | lowerCamelCase，与 DTO 字段一致 | `pageNo` `pageSize` | `page_no` |
| 配置键 | kebab-case，按域分组 | `spring.datasource.url` | `spring.datasourceUrl` |

## 统一响应

四个字段固定为 `code` / `message` / `data` / `traceId`，禁止增删字段、禁止用 HTTP 状态码表达业务失败（业务失败一律 200 + 非 0 code）。

`vo/Code.java`：错误码统一接口，业务码与通用码都实现它。

```java
package com.example.ordercenter.vo;

public interface Code {

    int getCode();

    String getMessage();
}
```

`vo/ResultCode.java`：通用码。

```java
package com.example.ordercenter.vo;

public enum ResultCode implements Code {

    SUCCESS(0, "success"),
    SYSTEM_ERROR(50000, "服务内部错误");

    private final int code;
    private final String message;

    ResultCode(int code, String message) {
        this.code = code;
        this.message = message;
    }

    @Override
    public int getCode() {
        return code;
    }

    @Override
    public String getMessage() {
        return message;
    }
}
```

`vo/Result.java`：唯一响应体，工厂方法统一在 `util.TraceIdHolder` 取轨迹 ID。

```java
package com.example.ordercenter.vo;

import com.example.ordercenter.util.TraceIdHolder;
import java.io.Serializable;

public class Result<T> implements Serializable {

    private final Integer code;
    private final String message;
    private final T data;
    private final String traceId;

    private Result(Integer code, String message, T data) {
        this.code = code;
        this.message = message;
        this.data = data;
        this.traceId = TraceIdHolder.get();
    }

    public static <T> Result<T> success(T data) {
        return new Result<>(ResultCode.SUCCESS.getCode(), ResultCode.SUCCESS.getMessage(), data);
    }

    public static Result<Void> success() {
        return new Result<>(ResultCode.SUCCESS.getCode(), ResultCode.SUCCESS.getMessage(), null);
    }

    public static <T> Result<T> failure(Code code) {
        return new Result<>(code.getCode(), code.getMessage(), null);
    }

    public static <T> Result<T> failure(int code, String message) {
        return new Result<>(code, message, null);
    }

    public Integer getCode() {
        return code;
    }

    public String getMessage() {
        return message;
    }

    public T getData() {
        return data;
    }

    public String getTraceId() {
        return traceId;
    }
}
```

`util/TraceIdHolder.java`：从 MDC 取轨迹 ID，无值时返回 `unknown`，禁止返回 null。

```java
package com.example.ordercenter.util;

import org.slf4j.MDC;

public final class TraceIdHolder {

    private static final String KEY = "traceId";

    private TraceIdHolder() {
    }

    public static String get() {
        String traceId = MDC.get(KEY);
        return traceId == null ? "unknown" : traceId;
    }

    public static void set(String traceId) {
        MDC.put(KEY, traceId);
    }

    public static void clear() {
        MDC.remove(KEY);
    }
}
```

`config/TraceIdFilter.java`：每个请求生成或透传 `X-Trace-Id`，并回写响应头。

```java
package com.example.ordercenter.config;

import com.example.ordercenter.util.TraceIdHolder;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.UUID;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

@Component
@Order(1)
public class TraceIdFilter extends OncePerRequestFilter {

    private static final String HEADER = "X-Trace-Id";

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String traceId = request.getHeader(HEADER);
        if (traceId == null || traceId.isBlank()) {
            traceId = UUID.randomUUID().toString().replace("-", "");
        }
        TraceIdHolder.set(traceId);
        response.setHeader(HEADER, traceId);
        try {
            chain.doFilter(request, response);
        } finally {
            TraceIdHolder.clear();
        }
    }
}
```

## 统一异常

错误码必须枚举化，禁止散落魔法数字；错误码段位固定：`0` 成功、`40001-40999` 业务失败、`50000` 系统失败。

`exception/ErrorCode.java`：

```java
package com.example.ordercenter.exception;

import com.example.ordercenter.vo.Code;

public enum ErrorCode implements Code {

    PARAM_INVALID(40001, "参数校验失败"),
    ORDER_NOT_FOUND(40002, "订单不存在"),
    ORDER_STATUS_ILLEGAL(40003, "订单状态不允许该操作"),
    STOCK_NOT_ENOUGH(40004, "库存不足"),
    USER_NOT_FOUND(40005, "用户不存在"),
    METHOD_NOT_ALLOWED(40006, "请求方法不支持"),
    RESOURCE_NOT_FOUND(40007, "资源不存在"),
    IDEMPOTENT_CONFLICT(40009, "数据已被其他请求修改，请刷新后重试"),
    SYSTEM_ERROR(50000, "服务内部错误");

    private final int code;
    private final String message;

    ErrorCode(int code, String message) {
        this.code = code;
        this.message = message;
    }

    @Override
    public int getCode() {
        return code;
    }

    @Override
    public String getMessage() {
        return message;
    }
}
```

`exception/BizException.java`：业务异常只带错误码与可选明细，不带堆栈噪声。

```java
package com.example.ordercenter.exception;

public class BizException extends RuntimeException {

    private final ErrorCode errorCode;
    private final String detail;

    public BizException(ErrorCode errorCode) {
        this(errorCode, null);
    }

    public BizException(ErrorCode errorCode, String detail) {
        super(detail == null ? errorCode.getMessage() : detail);
        this.errorCode = errorCode;
        this.detail = detail;
    }

    public ErrorCode getErrorCode() {
        return errorCode;
    }

    public String getDetail() {
        return detail;
    }
}
```

`exception/GlobalExceptionHandler.java`：所有异常在此兜底，Controller 里禁止写 try/catch。

```java
package com.example.ordercenter.exception;

import com.example.ordercenter.util.TraceIdHolder;
import com.example.ordercenter.vo.Result;
import jakarta.validation.ConstraintViolation;
import jakarta.validation.ConstraintViolationException;
import java.util.stream.Collectors;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.validation.BindException;
import org.springframework.validation.FieldError;
import org.springframework.web.HttpRequestMethodNotSupportedException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@Slf4j
@RestControllerAdvice
public class GlobalExceptionHandler {

    @ExceptionHandler(BizException.class)
    public Result<Void> handleBizException(BizException ex) {
        log.warn("[{}] 业务异常 code={} message={}", TraceIdHolder.get(), ex.getErrorCode().getCode(), ex.getMessage());
        if (ex.getDetail() == null) {
            return Result.failure(ex.getErrorCode());
        }
        return Result.failure(ex.getErrorCode().getCode(), ex.getDetail());
    }

    @ExceptionHandler(MethodArgumentNotValidException.class)
    public Result<Void> handleMethodArgumentNotValid(MethodArgumentNotValidException ex) {
        String detail = ex.getBindingResult().getFieldErrors().stream()
                .map(this::formatFieldError)
                .collect(Collectors.joining("; "));
        log.warn("[{}] 参数校验失败 {}", TraceIdHolder.get(), detail);
        return Result.failure(ErrorCode.PARAM_INVALID.getCode(), detail);
    }

    @ExceptionHandler(BindException.class)
    public Result<Void> handleBindException(BindException ex) {
        String detail = ex.getBindingResult().getFieldErrors().stream()
                .map(this::formatFieldError)
                .collect(Collectors.joining("; "));
        log.warn("[{}] 参数绑定失败 {}", TraceIdHolder.get(), detail);
        return Result.failure(ErrorCode.PARAM_INVALID.getCode(), detail);
    }

    @ExceptionHandler(ConstraintViolationException.class)
    public Result<Void> handleConstraintViolation(ConstraintViolationException ex) {
        String detail = ex.getConstraintViolations().stream()
                .map(ConstraintViolation::getMessage)
                .collect(Collectors.joining("; "));
        log.warn("[{}] 参数校验失败 {}", TraceIdHolder.get(), detail);
        return Result.failure(ErrorCode.PARAM_INVALID.getCode(), detail);
    }

    @ExceptionHandler(HttpMessageNotReadableException.class)
    public Result<Void> handleNotReadable(HttpMessageNotReadableException ex) {
        log.warn("[{}] 请求体无法解析", TraceIdHolder.get(), ex);
        return Result.failure(ErrorCode.PARAM_INVALID.getCode(), "请求体格式错误");
    }

    @ExceptionHandler(HttpRequestMethodNotSupportedException.class)
    public Result<Void> handleMethodNotSupported(HttpRequestMethodNotSupportedException ex) {
        log.warn("[{}] 请求方法不支持 {}", TraceIdHolder.get(), ex.getMethod());
        return Result.failure(ErrorCode.METHOD_NOT_ALLOWED);
    }

    @ExceptionHandler(Exception.class)
    public Result<Void> handleUnknown(Exception ex) {
        log.error("[{}] 未捕获异常", TraceIdHolder.get(), ex);
        return Result.failure(ErrorCode.SYSTEM_ERROR);
    }

    private String formatFieldError(FieldError error) {
        return error.getField() + " " + error.getDefaultMessage();
    }
}
```

## 统一分页

分页响应固定四字段 `list` / `total` / `pageNo` / `pageSize`，页码从 1 开始，`pageSize` 上限 100。

`query/PageQuery.java`：所有列表入参的父类，配合 `@Valid` 生效。

```java
package com.example.ordercenter.query;

import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;

public class PageQuery {

    @Min(value = 1, message = "pageNo 最小为 1")
    private long pageNo = 1;

    @Min(value = 1, message = "pageSize 最小为 1")
    @Max(value = 100, message = "pageSize 最大为 100")
    private long pageSize = 10;

    public long offset() {
        return (pageNo - 1) * pageSize;
    }

    public long getPageNo() {
        return pageNo;
    }

    public void setPageNo(long pageNo) {
        this.pageNo = pageNo;
    }

    public long getPageSize() {
        return pageSize;
    }

    public void setPageSize(long pageSize) {
        this.pageSize = pageSize;
    }
}
```

`vo/PageResult.java`：

```java
package com.example.ordercenter.vo;

import com.baomidou.mybatisplus.core.metadata.IPage;
import java.io.Serializable;
import java.util.Collections;
import java.util.List;
import java.util.function.Function;
import java.util.stream.Collectors;

public class PageResult<T> implements Serializable {

    private final List<T> list;
    private final long total;
    private final long pageNo;
    private final long pageSize;

    private PageResult(List<T> list, long total, long pageNo, long pageSize) {
        this.list = list;
        this.total = total;
        this.pageNo = pageNo;
        this.pageSize = pageSize;
    }

    public static <T> PageResult<T> of(IPage<T> page) {
        return new PageResult<>(page.getRecords(), page.getTotal(), page.getCurrent(), page.getSize());
    }

    public static <E, T> PageResult<T> of(IPage<E> page, Function<E, T> converter) {
        List<T> list = page.getRecords().stream().map(converter).collect(Collectors.toList());
        return new PageResult<>(list, page.getTotal(), page.getCurrent(), page.getSize());
    }

    public static <T> PageResult<T> empty(long pageNo, long pageSize) {
        return new PageResult<>(Collections.emptyList(), 0L, pageNo, pageSize);
    }

    public List<T> getList() {
        return list;
    }

    public long getTotal() {
        return total;
    }

    public long getPageNo() {
        return pageNo;
    }

    public long getPageSize() {
        return pageSize;
    }
}
```

## 数据访问

Mapper 一律继承 `BaseMapper<Entity>`，单表增删改查不写 SQL；多表、聚合、动态条件写 XML，放在 `src/main/resources/mapper/{Name}Mapper.xml`。

`entity/Order.java`：逻辑删除用 `@TableLogic`，乐观锁用 `@Version`，审计字段用 `FieldFill` 自动填充。

```java
package com.example.ordercenter.entity;

import com.baomidou.mybatisplus.annotation.FieldFill;
import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableField;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableLogic;
import com.baomidou.mybatisplus.annotation.TableName;
import com.baomidou.mybatisplus.annotation.Version;
import java.math.BigDecimal;
import java.time.LocalDateTime;
import lombok.Getter;
import lombok.Setter;

@Getter
@Setter
@TableName("order_info")
public class Order {

    @TableId(type = IdType.ASSIGN_ID)
    private Long id;

    private Long userId;

    private String orderNo;

    private Integer status;

    private BigDecimal totalAmount;

    @Version
    private Integer version;

    @TableLogic
    private Integer deleted;

    @TableField(fill = FieldFill.INSERT)
    private LocalDateTime createdAt;

    @TableField(fill = FieldFill.ALWAYS)
    private LocalDateTime updatedAt;
}
```

`repository/OrderMapper.java`：

```java
package com.example.ordercenter.repository;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.example.ordercenter.entity.Order;
import com.example.ordercenter.query.OrderQuery;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface OrderMapper extends BaseMapper<Order> {

    List<Order> selectByCondition(@Param("query") OrderQuery query);

    int decreaseStock(@Param("skuId") Long skuId, @Param("quantity") int quantity);
}
```

`resources/mapper/OrderMapper.xml`：复杂查询写在这里，`#{}` 防注入，禁止 `${}` 拼接用户输入。

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE mapper PUBLIC "-//mybatis.org//DTD Mapper 3.0//EN" "http://mybatis.org/dtd/mybatis-3-mapper.dtd">
<mapper namespace="com.example.ordercenter.repository.OrderMapper">

    <sql id="Base_Column_List">
        id, user_id, order_no, status, total_amount, version, deleted, created_at, updated_at
    </sql>

    <select id="selectByCondition" resultType="com.example.ordercenter.entity.Order">
        SELECT
        <include refid="Base_Column_List"/>
        FROM order_info
        WHERE deleted = 0
        <if test="query.status != null">
            AND status = #{query.status}
        </if>
        <if test="query.userId != null">
            AND user_id = #{query.userId}
        </if>
        <if test="query.orderNo != null and query.orderNo.length() > 0">
            AND order_no = #{query.orderNo}
        </if>
        ORDER BY created_at DESC
        LIMIT #{query.offset}, #{query.pageSize}
    </select>

    <update id="decreaseStock">
        UPDATE inventory
        SET available = available - #{quantity}
        WHERE sku_id = #{skuId}
          AND available &gt;= #{quantity}
    </update>
</mapper>
```

`config/MyBatisPlusConfig.java`：分页插件与乐观锁插件必须同时注册，审计字段自动填充。

```java
package com.example.ordercenter.config;

import com.baomidou.mybatisplus.annotation.DbType;
import com.baomidou.mybatisplus.core.handlers.MetaObjectHandler;
import com.baomidou.mybatisplus.extension.plugins.MybatisPlusInterceptor;
import com.baomidou.mybatisplus.extension.plugins.inner.OptimisticLockerInnerInterceptor;
import com.baomidou.mybatisplus.extension.plugins.inner.PaginationInnerInterceptor;
import java.time.LocalDateTime;
import org.mybatis.spring.annotation.MapperScan;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
@MapperScan("com.example.ordercenter.repository")
public class MyBatisPlusConfig {

    @Bean
    public MybatisPlusInterceptor mybatisPlusInterceptor() {
        MybatisPlusInterceptor interceptor = new MybatisPlusInterceptor();
        PaginationInnerInterceptor pagination = new PaginationInnerInterceptor(DbType.MYSQL);
        pagination.setMaxLimit(100L);
        interceptor.addInnerInterceptor(pagination);
        interceptor.addInnerInterceptor(new OptimisticLockerInnerInterceptor());
        return interceptor;
    }

    @Bean
    public MetaObjectHandler metaObjectHandler() {
        return new MetaObjectHandler() {
            @Override
            public void insertFill(MetaObject metaObject) {
                this.strictInsertFill(metaObject, "createdAt", LocalDateTime.class, LocalDateTime.now());
                this.strictInsertFill(metaObject, "updatedAt", LocalDateTime.class, LocalDateTime.now());
            }

            @Override
            public void updateFill(MetaObject metaObject) {
                this.strictUpdateFill(metaObject, "updatedAt", LocalDateTime.class, LocalDateTime.now());
            }
        };
    }
}
```

用法约定：

| 场景 | 写法 |
| --- | --- |
| 按主键查 | `orderMapper.selectById(id)`，结果为空时抛 `BizException(ORDER_NOT_FOUND)` |
| 条件单条 | `orderMapper.selectOne(new LambdaQueryWrapper<Order>().eq(Order::getOrderNo, orderNo))` |
| 批量查 | `orderMapper.selectBatchIds(ids)`，禁止 for 循环逐条查 |
| 逻辑删除 | `orderMapper.deleteById(id)`，`@TableLogic` 自动转 UPDATE |
| 乐观锁更新 | 先查实体拿到 `version`，改字段后 `updateById`，返回 0 表示并发冲突 |
| 分页 | `new Page<>(query.getPageNo(), query.getPageSize())` 交给 `selectPage` |

## 校验

入参对象统一放 `dto` / `query`，字段上打 jakarta.validation 注解；Controller 参数必须加 `@Valid`，校验失败由 `GlobalExceptionHandler` 统一返回 40001。

`dto/CreateOrderRequest.java`：

```java
package com.example.ordercenter.dto;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;
import java.util.List;

public class CreateOrderRequest {

    @NotNull(message = "userId 不能为空")
    private Long userId;

    @NotEmpty(message = "items 不能为空")
    @Valid
    private List<OrderItemLine> items;

    @Size(max = 200, message = "remark 长度不能超过 200")
    private String remark;

    public Long getUserId() {
        return userId;
    }

    public void setUserId(Long userId) {
        this.userId = userId;
    }

    public List<OrderItemLine> getItems() {
        return items;
    }

    public void setItems(List<OrderItemLine> items) {
        this.items = items;
    }

    public String getRemark() {
        return remark;
    }

    public void setRemark(String remark) {
        this.remark = remark;
    }

    public static class OrderItemLine {

        @NotNull(message = "skuId 不能为空")
        private Long skuId;

        @NotNull(message = "quantity 不能为空")
        @Min(value = 1, message = "quantity 最小为 1")
        @Max(value = 99, message = "quantity 最大为 99")
        private Integer quantity;

        public Long getSkuId() {
            return skuId;
        }

        public void setSkuId(Long skuId) {
            this.skuId = skuId;
        }

        public Integer getQuantity() {
            return quantity;
        }

        public void setQuantity(Integer quantity) {
            this.quantity = quantity;
        }
    }
}
```

`controller/OrderController.java`：`@Valid` 位置固定，禁止在 Controller 里手写校验。

```java
package com.example.ordercenter.controller;

import com.example.ordercenter.dto.ChangeStatusRequest;
import com.example.ordercenter.dto.CreateOrderRequest;
import com.example.ordercenter.query.OrderPageQuery;
import com.example.ordercenter.service.OrderService;
import com.example.ordercenter.vo.OrderVO;
import com.example.ordercenter.vo.PageResult;
import com.example.ordercenter.vo.Result;
import jakarta.validation.Valid;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1/orders")
@Validated
public class OrderController {

    private final OrderService orderService;

    public OrderController(OrderService orderService) {
        this.orderService = orderService;
    }

    @PostMapping
    public Result<OrderVO> create(@Valid @RequestBody CreateOrderRequest request) {
        return Result.success(orderService.create(request));
    }

    @GetMapping("/{orderNo}")
    public Result<OrderVO> detail(@PathVariable String orderNo) {
        return Result.success(orderService.getByOrderNo(orderNo));
    }

    @GetMapping
    public Result<PageResult<OrderVO>> page(@Valid OrderPageQuery query) {
        return Result.success(orderService.page(query));
    }

    @PutMapping("/{orderNo}/status")
    public Result<Void> changeStatus(@PathVariable String orderNo,
                                     @Valid @RequestBody ChangeStatusRequest request) {
        orderService.changeStatus(orderNo, request.getStatus());
        return Result.success();
    }
}
```

## 测试

Controller 层用 `@WebMvcTest` + `@MockBean` 打桩 service，Service 层用 Mockito 打桩 repository，断言统一 AssertJ。

`src/test/java/com/example/ordercenter/controller/OrderControllerTest.java`：

```java
package com.example.ordercenter.controller;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.example.ordercenter.exception.BizException;
import com.example.ordercenter.exception.ErrorCode;
import com.example.ordercenter.service.OrderService;
import com.example.ordercenter.vo.OrderVO;
import java.math.BigDecimal;
import java.time.LocalDateTime;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.WebMvcTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;

@WebMvcTest(OrderController.class)
class OrderControllerTest {

    @Autowired
    private MockMvc mockMvc;

    @MockBean
    private OrderService orderService;

    @Test
    @DisplayName("ac01 缺少商品行时返回 40001")
    void ac01_missingItemsReturnsParamInvalid() throws Exception {
        mockMvc.perform(post("/api/v1/orders")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"userId\":1001,\"items\":[]}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(40001))
                .andExpect(jsonPath("$.data").doesNotExist());
    }

    @Test
    @DisplayName("ac02 创建成功返回订单号与 traceId")
    void ac02_createOrderReturnsOrderNo() throws Exception {
        OrderVO vo = new OrderVO();
        vo.setOrderNo("SO20260101001");
        vo.setStatus(0);
        vo.setTotalAmount(new BigDecimal("199.00"));
        vo.setCreatedAt(LocalDateTime.of(2026, 1, 1, 10, 0));
        when(orderService.create(any())).thenReturn(vo);

        mockMvc.perform(post("/api/v1/orders")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"userId\":1001,\"items\":[{\"skuId\":9001,\"quantity\":2}]}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.orderNo").value("SO20260101001"))
                .andExpect(jsonPath("$.traceId").isNotEmpty());
    }

    @Test
    @DisplayName("ac03 订单不存在时返回 40002")
    void ac03_orderNotFoundReturns40002() throws Exception {
        when(orderService.getByOrderNo("SO000")).thenThrow(new BizException(ErrorCode.ORDER_NOT_FOUND));

        mockMvc.perform(get("/api/v1/orders/SO000"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(40002))
                .andExpect(jsonPath("$.message").value("订单不存在"));
    }
}
```

`src/test/java/com/example/ordercenter/service/impl/OrderServiceImplTest.java`：

```java
package com.example.ordercenter.service.impl;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.example.ordercenter.entity.Order;
import com.example.ordercenter.exception.BizException;
import com.example.ordercenter.exception.ErrorCode;
import com.example.ordercenter.repository.OrderMapper;
import com.example.ordercenter.service.OrderStatus;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

@ExtendWith(MockitoExtension.class)
class OrderServiceImplTest {

    @Mock
    private OrderMapper orderMapper;

    @InjectMocks
    private OrderServiceImpl orderService;

    @Test
    @DisplayName("ac02 已支付订单可以发货，更新携带乐观锁版本号")
    void ac02_paidOrderCanShip() {
        Order order = new Order();
        order.setId(1001L);
        order.setOrderNo("SO20260101001");
        order.setStatus(OrderStatus.PAID.getCode());
        order.setVersion(3);
        when(orderMapper.selectOne(any())).thenReturn(order);
        when(orderMapper.updateById(any())).thenReturn(1);

        orderService.changeStatus("SO20260101001", OrderStatus.SHIPPED.getCode());

        ArgumentCaptor<Order> captor = ArgumentCaptor.forClass(Order.class);
        verify(orderMapper).updateById(captor.capture());
        assertThat(captor.getValue().getStatus()).isEqualTo(OrderStatus.SHIPPED.getCode());
        assertThat(captor.getValue().getVersion()).isEqualTo(3);
    }

    @Test
    @DisplayName("ac03 已取消订单不允许发货，抛出 40003")
    void ac03_cancelledOrderCannotShip() {
        Order order = new Order();
        order.setId(1002L);
        order.setStatus(OrderStatus.CANCELLED.getCode());
        order.setVersion(1);
        when(orderMapper.selectOne(any())).thenReturn(order);

        assertThatThrownBy(() -> orderService.changeStatus("SO20260101002", OrderStatus.SHIPPED.getCode()))
                .isInstanceOf(BizException.class)
                .satisfies(ex -> assertThat(((BizException) ex).getErrorCode())
                        .isEqualTo(ErrorCode.ORDER_STATUS_ILLEGAL));
        verify(orderMapper, never()).updateById(any());
    }

    @Test
    @DisplayName("订单不存在时抛出 40002")
    void orderNotFoundThrows40002() {
        when(orderMapper.selectOne(any())).thenReturn(null);

        assertThatThrownBy(() -> orderService.changeStatus("SO000", OrderStatus.SHIPPED.getCode()))
                .isInstanceOf(BizException.class)
                .satisfies(ex -> assertThat(((BizException) ex).getErrorCode())
                        .isEqualTo(ErrorCode.ORDER_NOT_FOUND));
    }
}
```

## 构建与验证命令

| 目的 | 命令 | 通过标准 |
| --- | --- | --- |
| 编译 | `mvn -q -DskipTests compile` | 退出码 0，无 `[ERROR]` |
| 全量测试 | `mvn -q test` | 退出码 0，输出 `Tests run: N, Failures: 0, Errors: 0` |
| 打包 | `mvn -q -DskipTests package` | 退出码 0，生成 `target/{project}-1.0.0.jar` |
| 只跑单测类 | `mvn -q test -Dtest=OrderServiceImplTest` | 退出码 0 |
| 离线编译 | `mvn -o -q -DskipTests compile` | 退出码 0 |
| 离线测试 | `mvn -o -q test` | 退出码 0 |

无外网环境：先在有网机器执行 `mvn -q dependency:go-offline` 把依赖拉全，再拷贝整个本地仓库（默认 `~/.m2/repository`）到目标机器，之后所有命令加 `-o`。本地仓库路径用 `mvn help:evaluate -Dexpression=settings.localRepository -q -DforceStdout` 确认。离线仍报缺包时，缺的是插件而非依赖，需在联网机器补跑一次 `mvn -q -DskipTests package`。

## 代码风格红线

| 红线 | 违规示例 | 正确做法 |
| --- | --- | --- |
| 禁止魔法值 | `if (status == 3)` | `OrderStatus.COMPLETED.getCode()` |
| 禁止吞异常 | `catch (Exception e) { }` | 记录日志并抛 `BizException`，或向上抛出 |
| 禁止在循环里查库 | `for (Long id : ids) { mapper.selectById(id); }` | `mapper.selectBatchIds(ids)` 一次查出再内存分组 |
| 禁止返回 null 集合 | `return null;` | `return Collections.emptyList();` |
| 禁止在 entity 上暴露 setter 给外部 | Controller 接收 `Order` 并 `setStatus` | 入参用 DTO，出参用 VO，entity 只在 service/repository 内流转 |
| 禁止硬编码密钥与连接串 | `password = "123456"` | 读环境变量或配置中心，仓库里只留配置键名 |
| 禁止在事务方法里调用外部 HTTP | `@Transactional` 方法内调支付网关 | 外部调用移到事务外，事务内只做落库 |
| 禁止向上抛出裸 `Exception` | `throws Exception` | 抛 `BizException` 或具体运行时异常 |
