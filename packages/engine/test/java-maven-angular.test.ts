import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SysGraphEngine } from '../src/workspace/engine.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFiles(rootDir: string, files: Record<string, string>): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(rootDir, relPath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content, 'utf8');
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Java, Maven, Spring, Angular & cross-stack HTTP graph extraction', () => {
  it('supports standalone plain Java projects without Maven, Gradle, or Spring', async () => {
    const repoDir = await makeTempDir('sysgraph-plain-java-');

    await writeFiles(repoDir, {
      'src/com/acme/AppMain.java': `
        package com.acme;

        import com.acme.engine.CoreEngine;
        import com.acme.domain.*;

        public class AppMain {
          public static void main(String[] args) {
            CoreEngine engine = new CoreEngine();
            Job job = new Job("compile");
            Result res = engine.execute(job);
            System.out.println(res);
          }
        }
      `,
      'src/com/acme/engine/CoreEngine.java': `
        package com.acme.engine;

        import com.acme.domain.Job;
        import com.acme.domain.Result;
        import static com.acme.util.Checksums.sha256;

        public class CoreEngine {
          private final WorkerPool pool = new WorkerPool();

          public Result execute(Job job) {
            String digest = sha256(job.name());
            return pool.dispatch(job, digest);
          }
        }
      `,
      // Same-package sibling referenced by CoreEngine WITHOUT an import statement
      'src/com/acme/engine/WorkerPool.java': `
        package com.acme.engine;

        import com.acme.domain.Job;
        import com.acme.domain.Result;

        class WorkerPool {
          Result dispatch(Job job, String digest) {
            return new Result(job.name() + ":" + digest);
          }
        }
      `,
      'src/com/acme/domain/Job.java': `
        package com.acme.domain;

        public record Job(String name) {}
      `,
      'src/com/acme/domain/Result.java': `
        package com.acme.domain;

        public record Result(String output) {}
      `,
      'src/com/acme/util/Checksums.java': `
        package com.acme.util;

        public final class Checksums {
          public static String sha256(String input) {
            return Integer.toHexString(input.hashCode());
          }
        }
      `,
    });

    const engine = new SysGraphEngine({
      rootPaths: [repoDir],
      initialDiffMode: 'off',
    });
    const graph = await engine.rebuild();

    // Entrypoint detected via `public static void main` without Spring
    const mainNode = graph.nodes.find((n) => n.label === 'AppMain.java');
    expect(mainNode).toBeDefined();
    expect(mainNode?.kind).toBe('file');
    expect(mainNode?.subkind).toBe('java-file');
    expect(mainNode?.tags).toContain('entrypoint');
    expect(mainNode?.summary).toContain('Entrypoint (java-main)');

    const coreNode = graph.nodes.find((n) => n.label === 'CoreEngine.java');
    const poolNode = graph.nodes.find((n) => n.label === 'WorkerPool.java');
    const jobNode = graph.nodes.find((n) => n.label === 'Job.java');
    const resultNode = graph.nodes.find((n) => n.label === 'Result.java');
    const checksumNode = graph.nodes.find((n) => n.label === 'Checksums.java');

    expect(coreNode?.subkind).toBe('java-file');
    expect(poolNode?.subkind).toBe('java-file');

    // Common base package `com.acme` is stripped so Tier 2 groups reflect actual subpackages
    const groupLabels = graph.nodes.filter((n) => n.kind === 'group').map((n) => n.label);
    expect(groupLabels).toContain('engine');
    expect(groupLabels).toContain('domain');
    expect(groupLabels).toContain('util');
    expect(groupLabels).not.toContain('src');

    const hasImport = (fromId?: string, toId?: string) =>
      graph.edges.some((e) => e.kind === 'imports' && !e.lifted && e.from === fromId && e.to === toId);

    // 1. Explicit import: AppMain -> CoreEngine
    expect(hasImport(mainNode?.id, coreNode?.id)).toBe(true);
    // 2. Wildcard `import com.acme.domain.*;` matched against referenced types `Job` & `Result`
    expect(hasImport(mainNode?.id, jobNode?.id)).toBe(true);
    expect(hasImport(mainNode?.id, resultNode?.id)).toBe(true);
    // 3. Static member import `import static com.acme.util.Checksums.sha256;`
    expect(hasImport(coreNode?.id, checksumNode?.id)).toBe(true);
    // 4. Implicit same-package Java class reference (CoreEngine -> WorkerPool without import)
    expect(hasImport(coreNode?.id, poolNode?.id)).toBe(true);

    // Lifted Tier 2 module imports exist (engine -> domain, engine -> util)
    const engineGroup = graph.nodes.find((n) => n.kind === 'group' && n.label === 'engine');
    const domainGroup = graph.nodes.find((n) => n.kind === 'group' && n.label === 'domain');
    const utilGroup = graph.nodes.find((n) => n.kind === 'group' && n.label === 'util');
    expect(
      graph.edges.some(
        (e) => e.kind === 'imports' && e.lifted && e.from === engineGroup?.id && e.to === domainGroup?.id,
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (e) => e.kind === 'imports' && e.lifted && e.from === engineGroup?.id && e.to === utilGroup?.id,
      ),
    ).toBe(true);
  });

  it('extracts multi-microservice compositions (root + web + rest pom.xml, Angular -> Spring & Spring -> Spring REST APIs, JDBC databases)', async () => {
    const workspaceDir = await makeTempDir('sysgraph-microservices-3pom-');

    await writeFiles(workspaceDir, {
      // ==================== MICROSERVICE 1: orders-service (3 POMs: root, web, rest) ====================
      'orders-service/pom.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <project xmlns="http://maven.apache.org/POM/4.0.0">
          <modelVersion>4.0.0</modelVersion>
          <groupId>com.acme.orders</groupId>
          <artifactId>orders-service</artifactId>
          <version>1.0.0-SNAPSHOT</version>
          <packaging>pom</packaging>
          <modules>
            <module>web</module>
            <module>rest</module>
          </modules>
        </project>
      `,
      'orders-service/web/pom.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <project xmlns="http://maven.apache.org/POM/4.0.0">
          <parent>
            <groupId>com.acme.orders</groupId>
            <artifactId>orders-service</artifactId>
            <version>1.0.0-SNAPSHOT</version>
          </parent>
          <artifactId>orders-web</artifactId>
        </project>
      `,
      'orders-service/web/package.json': JSON.stringify({
        name: 'orders-web',
        dependencies: {
          '@angular/core': '^19.0.0',
          '@angular/common': '^19.0.0',
        },
      }),
      'orders-service/web/angular.json': JSON.stringify({
        version: 1,
        projects: {
          'orders-web': { root: '', sourceRoot: 'src' },
        },
      }),
      'orders-service/web/proxy.conf.json': JSON.stringify({
        '/api': {
          target: 'http://localhost:8081',
          secure: false,
        },
      }),
      'orders-service/web/src/environments/environment.ts': `
        export const environment = {
          production: false,
          apiUrl: '/api',
        };
      `,
      'orders-service/web/src/app/orders/orders-api.service.ts': `
        import { Injectable } from '@angular/core';
        import { HttpClient } from '@angular/common/http';
        import { environment } from '../../environments/environment';

        export interface OrderDto {
          id: string;
          totalCents: number;
        }

        @Injectable({ providedIn: 'root' })
        export class OrdersApiService {
          private readonly baseUrl = \`\${environment.apiUrl}/orders\`;

          constructor(private readonly http: HttpClient) {}

          listOrders() {
            return this.http.get<OrderDto[]>(this.baseUrl);
          }

          getOrder(orderId: string) {
            return this.http.get<OrderDto>(\`\${this.baseUrl}/\${orderId}\`);
          }

          createOrder(payload: Partial<OrderDto>) {
            return this.http.post<OrderDto>(this.baseUrl, payload);
          }
        }
      `,
      'orders-service/web/src/app/orders/orders-page.component.ts': `
        import { Component } from '@angular/core';
        import { OrdersApiService } from './orders-api.service';

        @Component({ selector: 'app-orders-page', template: '' })
        export class OrdersPageComponent {
          constructor(private readonly api: OrdersApiService) {}
        }
      `,
      'orders-service/rest/pom.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <project xmlns="http://maven.apache.org/POM/4.0.0">
          <parent>
            <groupId>com.acme.orders</groupId>
            <artifactId>orders-service</artifactId>
            <version>1.0.0-SNAPSHOT</version>
          </parent>
          <artifactId>orders-rest</artifactId>
          <dependencies>
            <dependency>
              <groupId>org.springframework.boot</groupId>
              <artifactId>spring-boot-starter-web</artifactId>
            </dependency>
            <dependency>
              <groupId>org.postgresql</groupId>
              <artifactId>postgresql</artifactId>
            </dependency>
          </dependencies>
        </project>
      `,
      'orders-service/rest/src/main/resources/application.yml': `
server:
  port: 8081
spring:
  application:
    name: orders-service
  datasource:
    url: jdbc:postgresql://orders-pg.internal:5432/orders_db?user=orders_admin&password=UltraSecretOrdersPassword99
services:
  billing:
    url: http://billing-service:8082
      `,
      'orders-service/rest/src/main/java/com/acme/orders/OrdersApplication.java': `
        package com.acme.orders;

        import org.springframework.boot.SpringApplication;
        import org.springframework.boot.autoconfigure.SpringBootApplication;

        @SpringBootApplication
        public class OrdersApplication {
          public static void main(String[] args) {
            SpringApplication.run(OrdersApplication.class, args);
          }
        }
      `,
      'orders-service/rest/src/main/java/com/acme/orders/controller/OrderController.java': `
        package com.acme.orders.controller;

        import com.acme.orders.service.OrderService;
        import org.springframework.web.bind.annotation.*;
        import java.util.List;

        @RestController
        @RequestMapping("/api/orders")
        public class OrderController {
          private final OrderService orderService;

          public OrderController(OrderService orderService) {
            this.orderService = orderService;
          }

          @GetMapping
          public List<String> listOrders() {
            return orderService.findAll();
          }

          @GetMapping("/{id}")
          public String getOrder(@PathVariable String id) {
            return orderService.findById(id);
          }

          @PostMapping
          public String createOrder(@RequestBody String payload) {
            return orderService.createAndBill(payload);
          }
        }
      `,
      'orders-service/rest/src/main/java/com/acme/orders/service/OrderService.java': `
        package com.acme.orders.service;

        import com.acme.orders.client.BillingRestClient;
        import com.acme.orders.client.BillingFeignClient;
        import org.springframework.stereotype.Service;
        import java.util.List;

        @Service
        public class OrderService {
          private final BillingRestClient billingClient;
          private final BillingFeignClient feignClient;

          public OrderService(BillingRestClient billingClient, BillingFeignClient feignClient) {
            this.billingClient = billingClient;
            this.feignClient = feignClient;
          }

          public List<String> findAll() { return List.of(); }
          public String findById(String id) { return billingClient.fetchInvoice(id); }
          public String createAndBill(String payload) { return billingClient.createInvoice(payload); }
          public void cancelOrder(String id) { feignClient.voidInvoice(id); }
        }
      `,
      'orders-service/rest/src/main/java/com/acme/orders/client/BillingRestClient.java': `
        package com.acme.orders.client;

        import org.springframework.beans.factory.annotation.Value;
        import org.springframework.stereotype.Component;
        import org.springframework.web.client.RestTemplate;
        import org.springframework.web.reactive.function.client.WebClient;

        @Component
        public class BillingRestClient {
          @Value("\${services.billing.url}")
          private String billingBaseUrl;

          private final RestTemplate restTemplate;
          private final WebClient webClient;

          public BillingRestClient(RestTemplate restTemplate, WebClient webClient) {
            this.restTemplate = restTemplate;
            this.webClient = webClient;
          }

          public String createInvoice(String req) {
            return restTemplate.postForObject(billingBaseUrl + "/api/invoices", req, String.class);
          }

          public String fetchInvoice(String invoiceId) {
            return webClient.get()
              .uri(billingBaseUrl + "/api/invoices/{id}", invoiceId)
              .retrieve()
              .bodyToMono(String.class)
              .block();
          }
        }
      `,
      'orders-service/rest/src/main/java/com/acme/orders/client/BillingFeignClient.java': `
        package com.acme.orders.client;

        import org.springframework.cloud.openfeign.FeignClient;
        import org.springframework.web.bind.annotation.DeleteMapping;
        import org.springframework.web.bind.annotation.PathVariable;

        @FeignClient(name = "billing-service", url = "\${services.billing.url}", path = "/api/invoices")
        public interface BillingFeignClient {
          @DeleteMapping("/{id}")
          void voidInvoice(@PathVariable("id") String id);
        }
      `,

      // ==================== MICROSERVICE 2: billing-service (3 POMs: root, web, rest) ====================
      'billing-service/pom.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <project xmlns="http://maven.apache.org/POM/4.0.0">
          <modelVersion>4.0.0</modelVersion>
          <groupId>com.acme.billing</groupId>
          <artifactId>billing-service</artifactId>
          <version>1.0.0-SNAPSHOT</version>
          <packaging>pom</packaging>
          <modules>
            <module>web</module>
            <module>rest</module>
          </modules>
        </project>
      `,
      'billing-service/web/pom.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <project xmlns="http://maven.apache.org/POM/4.0.0">
          <parent>
            <groupId>com.acme.billing</groupId>
            <artifactId>billing-service</artifactId>
            <version>1.0.0-SNAPSHOT</version>
          </parent>
          <artifactId>billing-web</artifactId>
        </project>
      `,
      'billing-service/web/package.json': JSON.stringify({
        name: 'billing-web',
        dependencies: { '@angular/core': '^19.0.0' },
      }),
      'billing-service/web/angular.json': JSON.stringify({
        version: 1,
        projects: { 'billing-web': { root: '', sourceRoot: 'src' } },
      }),
      'billing-service/web/src/app/invoices/invoices-api.service.ts': `
        import { Injectable } from '@angular/core';
        import { HttpClient } from '@angular/common/http';

        @Injectable({ providedIn: 'root' })
        export class InvoicesApiService {
          constructor(private readonly http: HttpClient) {}

          listInvoices() {
            return this.http.get('/api/invoices');
          }
        }
      `,
      'billing-service/rest/pom.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <project xmlns="http://maven.apache.org/POM/4.0.0">
          <parent>
            <groupId>com.acme.billing</groupId>
            <artifactId>billing-service</artifactId>
            <version>1.0.0-SNAPSHOT</version>
          </parent>
          <artifactId>billing-rest</artifactId>
        </project>
      `,
      'billing-service/rest/src/main/resources/application.properties': `
server.port=8082
spring.application.name=billing-service
spring.datasource.url=jdbc:mysql://billing-mysql.internal:3306/billing_db?user=billing_user&password=TopSecretMysqlPassword88
      `,
      'billing-service/rest/src/main/java/com/acme/billing/BillingApplication.java': `
        package com.acme.billing;

        import org.springframework.boot.autoconfigure.SpringBootApplication;

        @SpringBootApplication
        public class BillingApplication {
          public static void main(String[] args) {}
        }
      `,
      'billing-service/rest/src/main/java/com/acme/billing/controller/InvoiceController.java': `
        package com.acme.billing.controller;

        import org.springframework.web.bind.annotation.*;
        import java.util.List;

        @RestController
        @RequestMapping("/api/invoices")
        public class InvoiceController {
          @GetMapping
          public List<String> listInvoices() { return List.of(); }

          @GetMapping("/{id}")
          public String getInvoice(@PathVariable String id) { return id; }

          @PostMapping
          public String createInvoice(@RequestBody String req) { return req; }

          @DeleteMapping("/{id}")
          public void deleteInvoice(@PathVariable String id) {}
        }
      `,
    });

    const engine = new SysGraphEngine({
      rootPaths: [workspaceDir],
      initialDiffMode: 'off',
    });
    const graph = await engine.rebuild();

    // Credential hygiene check across entire serialized graph
    const serialized = JSON.stringify(graph);
    expect(serialized).not.toContain('UltraSecretOrdersPassword99');
    expect(serialized).not.toContain('orders_admin');
    expect(serialized).not.toContain('TopSecretMysqlPassword88');
    expect(serialized).not.toContain('billing_user');

    // Tier 1 services: orders-service and billing-service (no orphan placeholder service!)
    const services = graph.nodes.filter((n) => n.kind === 'service');
    expect(services.map((s) => s.label).sort()).toEqual(['billing-service', 'orders-service']);

    const ordersSvc = services.find((s) => s.label === 'orders-service')!;
    const billingSvc = services.find((s) => s.label === 'billing-service')!;

    // Tier 1 databases wired to their respective owning microservices
    const dbs = graph.nodes.filter((n) => n.kind === 'database');
    const ordersDb = dbs.find((d) => d.subkind === 'postgres');
    const billingDb = dbs.find((d) => d.subkind === 'mysql');
    expect(ordersDb).toBeDefined();
    expect(billingDb).toBeDefined();
    expect(
      graph.edges.some((e) => e.kind === 'connects_to' && e.from === ordersSvc.id && e.to === ordersDb?.id),
    ).toBe(true);
    expect(
      graph.edges.some((e) => e.kind === 'connects_to' && e.from === billingSvc.id && e.to === billingDb?.id),
    ).toBe(true);

    // Tier 2 modules: `web` (angular-module) and `rest` (maven-module) under each microservice
    const ordersWeb = graph.nodes.find(
      (n) => n.kind === 'group' && n.parentId === ordersSvc.id && n.label === 'web',
    );
    const ordersRest = graph.nodes.find(
      (n) => n.kind === 'group' && n.parentId === ordersSvc.id && n.label === 'rest',
    );
    const billingWeb = graph.nodes.find(
      (n) => n.kind === 'group' && n.parentId === billingSvc.id && n.label === 'web',
    );
    const billingRest = graph.nodes.find(
      (n) => n.kind === 'group' && n.parentId === billingSvc.id && n.label === 'rest',
    );

    expect(ordersWeb?.subkind).toBe('angular-module');
    expect(ordersRest?.subkind).toBe('maven-module');
    expect(billingWeb?.subkind).toBe('angular-module');
    expect(billingRest?.subkind).toBe('maven-module');

    // Internal Angular `web` -> Spring `rest` HTTP API calls (`orders-api.service.ts` -> `OrderController.java`)
    const ordersApiTs = graph.nodes.find((n) => n.label === 'orders-api.service.ts')!;
    const orderControllerJava = graph.nodes.find((n) => n.label === 'OrderController.java')!;
    const internalOrdersCall = graph.edges.find(
      (e) => e.kind === 'calls' && !e.lifted && e.from === ordersApiTs.id && e.to === orderControllerJava.id,
    );
    expect(internalOrdersCall).toBeDefined();
    expect(internalOrdersCall?.weight).toBe(3);
    expect(internalOrdersCall?.metadata.endpoints).toEqual([
      'GET /api/orders',
      'GET /api/orders/{}',
      'POST /api/orders',
    ]);

    // Internal Angular `web` -> Spring `rest` inside billing-service (`invoices-api.service.ts` -> `InvoiceController.java`)
    const invoicesApiTs = graph.nodes.find((n) => n.label === 'invoices-api.service.ts')!;
    const invoiceControllerJava = graph.nodes.find((n) => n.label === 'InvoiceController.java')!;
    expect(
      graph.edges.some(
        (e) =>
          e.kind === 'calls' &&
          !e.lifted &&
          e.from === invoicesApiTs.id &&
          e.to === invoiceControllerJava.id &&
          e.label === 'GET /api/invoices',
      ),
    ).toBe(true);

    // Cross-microservice Spring `orders-service/rest` -> Spring `billing-service/rest` HTTP API calls
    const billingRestClientJava = graph.nodes.find((n) => n.label === 'BillingRestClient.java')!;
    const billingFeignClientJava = graph.nodes.find((n) => n.label === 'BillingFeignClient.java')!;

    const restClientCrossCall = graph.edges.find(
      (e) =>
        e.kind === 'calls' &&
        !e.lifted &&
        e.from === billingRestClientJava.id &&
        e.to === invoiceControllerJava.id,
    );
    expect(restClientCrossCall).toBeDefined();
    expect(restClientCrossCall?.weight).toBe(2);
    expect(restClientCrossCall?.metadata.endpoints).toEqual([
      'GET /api/invoices/{}',
      'POST /api/invoices',
    ]);

    const feignCrossCall = graph.edges.find(
      (e) =>
        e.kind === 'calls' &&
        !e.lifted &&
        e.from === billingFeignClientJava.id &&
        e.to === invoiceControllerJava.id,
    );
    expect(feignCrossCall?.label).toBe('DELETE /api/invoices/{}');
    expect(feignCrossCall?.metadata.endpoints).toEqual(['DELETE /api/invoices/{}']);

    // Lifted HTTP `calls` edges at Tier 2 (web -> rest, orders/rest -> billing/rest) and Tier 1 (orders-service -> billing-service)
    expect(
      graph.edges.some(
        (e) => e.kind === 'calls' && e.lifted && e.from === ordersWeb?.id && e.to === ordersRest?.id,
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (e) => e.kind === 'calls' && e.lifted && e.from === ordersRest?.id && e.to === billingRest?.id,
      ),
    ).toBe(true);
    const tier1CrossServiceCall = graph.edges.find(
      (e) => e.kind === 'calls' && e.lifted && e.from === ordersSvc.id && e.to === billingSvc.id,
    );
    expect(tier1CrossServiceCall).toBeDefined();
    expect(tier1CrossServiceCall?.weight).toBe(3);

    // Also verify multi-root mode when microservices live in separate repository roots!
    const multiRootEngine = new SysGraphEngine({
      rootPaths: [
        path.join(workspaceDir, 'orders-service'),
        path.join(workspaceDir, 'billing-service'),
      ],
      initialDiffMode: 'off',
    });
    const multiRootGraph = await multiRootEngine.rebuild();
    const mrOrdersSvc = multiRootGraph.nodes.find(
      (n) => n.kind === 'service' && n.label === 'orders-service',
    );
    const mrBillingSvc = multiRootGraph.nodes.find(
      (n) => n.kind === 'service' && n.label === 'billing-service',
    );
    expect(mrOrdersSvc).toBeDefined();
    expect(mrBillingSvc).toBeDefined();
    expect(
      multiRootGraph.edges.some(
        (e) =>
          e.kind === 'calls' &&
          e.lifted &&
          e.from === mrOrdersSvc?.id &&
          e.to === mrBillingSvc?.id &&
          e.weight === 3,
      ),
    ).toBe(true);
  });

  it('works cleanly when opening a single 3-POM microservice directly or cross-language JAX-RS / FastAPI / fetch stacks', async () => {
    const singleSvcDir = await makeTempDir('sysgraph-single-3pom-');

    await writeFiles(singleSvcDir, {
      'pom.xml': `
        <project>
          <groupId>org.example</groupId>
          <artifactId>catalog-service</artifactId>
          <packaging>pom</packaging>
          <modules>
            <module>web</module>
            <module>rest</module>
          </modules>
        </project>
      `,
      'web/pom.xml': `<project><artifactId>catalog-web</artifactId></project>`,
      'web/src/api.ts': `
        export async function loadItem(id: string) {
          const res = await fetch(\`/v1/items/\${id}\`);
          return res.json();
        }
      `,
      'rest/pom.xml': `<project><artifactId>catalog-rest</artifactId></project>`,
      'rest/src/main/java/org/example/catalog/ItemResource.java': `
        package org.example.catalog;

        import jakarta.ws.rs.GET;
        import jakarta.ws.rs.Path;
        import jakarta.ws.rs.PathParam;

        @Path("/v1/items")
        public class ItemResource {
          @GET
          @Path("/{itemId}")
          public String getItem(@PathParam("itemId") String itemId) {
            return itemId;
          }
        }
      `,
    });

    const engine = new SysGraphEngine({
      rootPaths: [singleSvcDir],
      initialDiffMode: 'off',
    });
    const graph = await engine.rebuild();

    const catalogSvc = graph.nodes.find((n) => n.kind === 'service');
    expect(catalogSvc?.label).toBe('catalog-service');

    const webGroup = graph.nodes.find((n) => n.kind === 'group' && n.label === 'web');
    const restGroup = graph.nodes.find((n) => n.kind === 'group' && n.label === 'rest');
    expect(webGroup).toBeDefined();
    expect(restGroup).toBeDefined();

    // Plain TS `fetch()` -> JAX-RS `@Path` / `@GET` (no Angular and no Spring required!)
    const apiTs = graph.nodes.find((n) => n.label === 'api.ts')!;
    const itemResourceJava = graph.nodes.find((n) => n.label === 'ItemResource.java')!;
    expect(
      graph.edges.some(
        (e) =>
          e.kind === 'calls' &&
          !e.lifted &&
          e.from === apiTs.id &&
          e.to === itemResourceJava.id &&
          e.label === 'GET /v1/items/{}',
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (e) => e.kind === 'calls' && e.lifted && e.from === webGroup?.id && e.to === restGroup?.id,
      ),
    ).toBe(true);
  });

  it('tags DI providers/consumers and resolves @Bean/@Produces/provider factories + interface-to-implementation wiring across Spring, Jakarta CDI, and Angular', async () => {
    const diWorkspace = await makeTempDir('sysgraph-general-di-');

    await writeFiles(diWorkspace, {
      // ==================== 1. Spring + Custom Stereotype + Lombok Service ====================
      'spring-orders/pom.xml': `
        <project>
          <groupId>com.acme</groupId>
          <artifactId>spring-orders</artifactId>
        </project>
      `,
      // Custom hexagonal stereotype meta-annotated with @Component
      'spring-orders/src/main/java/com/acme/orders/shared/UseCase.java': `
        package com.acme.orders.shared;

        import org.springframework.stereotype.Component;

        @Component
        public @interface UseCase {}
      `,
      // Domain port interface (zero knowledge of Stripe or Mock implementations)
      'spring-orders/src/main/java/com/acme/orders/port/PaymentGateway.java': `
        package com.acme.orders.port;

        public interface PaymentGateway {
          String charge(int cents);
        }
      `,
      // Strategy multi-binding interface (`List<OrderValidator>`)
      'spring-orders/src/main/java/com/acme/orders/port/OrderValidator.java': `
        package com.acme.orders.port;

        public interface OrderValidator {
          boolean valid(String sku);
        }
      `,
      'spring-orders/src/main/java/com/acme/orders/adapter/StripePaymentGateway.java': `
        package com.acme.orders.adapter;

        import com.acme.orders.port.PaymentGateway;
        import org.springframework.context.annotation.Primary;
        import org.springframework.stereotype.Service;
        import org.springframework.web.reactive.function.client.WebClient;

        @Service("stripe")
        @Primary
        public class StripePaymentGateway implements PaymentGateway {
          private final WebClient webClient;

          public StripePaymentGateway(WebClient webClient) {
            this.webClient = webClient;
          }

          @Override
          public String charge(int cents) { return "ok"; }
        }
      `,
      'spring-orders/src/main/java/com/acme/orders/adapter/FallbackPaymentGateway.java': `
        package com.acme.orders.adapter;

        import com.acme.orders.port.PaymentGateway;
        import org.springframework.stereotype.Service;

        @Service("fallback")
        public class FallbackPaymentGateway implements PaymentGateway {
          @Override
          public String charge(int cents) { return "fallback"; }
        }
      `,
      'spring-orders/src/main/java/com/acme/orders/adapter/InventoryValidator.java': `
        package com.acme.orders.adapter;

        import com.acme.orders.port.OrderValidator;
        import org.springframework.stereotype.Component;

        @Component
        public class InventoryValidator implements OrderValidator {
          @Override public boolean valid(String sku) { return true; }
        }
      `,
      'spring-orders/src/main/java/com/acme/orders/adapter/FraudValidator.java': `
        package com.acme.orders.adapter;

        import com.acme.orders.port.OrderValidator;
        import org.springframework.stereotype.Component;

        @Component
        public class FraudValidator implements OrderValidator {
          @Override public boolean valid(String sku) { return true; }
        }
      `,
      // @Configuration @Bean producer class (never imported by StripePaymentGateway or PlaceOrderUseCase!)
      'spring-orders/src/main/java/com/acme/orders/config/HttpBeansConfig.java': `
        package com.acme.orders.config;

        import org.springframework.context.annotation.Bean;
        import org.springframework.context.annotation.Configuration;
        import org.springframework.web.reactive.function.client.WebClient;

        @Configuration
        public class HttpBeansConfig {
          @Bean
          public WebClient paymentWebClient() {
            return WebClient.builder().build();
          }
        }
      `,
      // Consumer using custom @UseCase stereotype + single-constructor injection of PaymentGateway & List<OrderValidator>
      'spring-orders/src/main/java/com/acme/orders/app/PlaceOrderUseCase.java': `
        package com.acme.orders.app;

        import com.acme.orders.port.OrderValidator;
        import com.acme.orders.port.PaymentGateway;
        import com.acme.orders.shared.UseCase;
        import java.util.List;

        @UseCase
        public class PlaceOrderUseCase {
          private final PaymentGateway paymentGateway;
          private final List<OrderValidator> validators;

          public PlaceOrderUseCase(PaymentGateway paymentGateway, List<OrderValidator> validators) {
            this.paymentGateway = paymentGateway;
            this.validators = validators;
          }
        }
      `,

      // ==================== 2. Jakarta EE / CDI / Quarkus Service ====================
      'jakarta-audit/pom.xml': `
        <project>
          <groupId>com.acme</groupId>
          <artifactId>jakarta-audit</artifactId>
        </project>
      `,
      'jakarta-audit/src/main/java/com/acme/audit/AuditSink.java': `
        package com.acme.audit;

        public interface AuditSink {
          void record(String event);
        }
      `,
      'jakarta-audit/src/main/java/com/acme/audit/KafkaAuditSink.java': `
        package com.acme.audit;

        import jakarta.enterprise.context.ApplicationScoped;
        import jakarta.inject.Named;

        @ApplicationScoped
        @Named("kafka")
        public class KafkaAuditSink implements AuditSink {
          @Override public void record(String event) {}
        }
      `,
      'jakarta-audit/src/main/java/com/acme/audit/AuditClockProducer.java': `
        package com.acme.audit;

        import jakarta.enterprise.context.ApplicationScoped;
        import jakarta.enterprise.inject.Produces;
        import java.time.Clock;

        @ApplicationScoped
        public class AuditClockProducer {
          @Produces
          public Clock utcClock() {
            return Clock.systemUTC();
          }
        }
      `,
      'jakarta-audit/src/main/java/com/acme/audit/AuditResource.java': `
        package com.acme.audit;

        import jakarta.enterprise.context.RequestScoped;
        import jakarta.inject.Inject;
        import jakarta.inject.Named;
        import jakarta.ws.rs.GET;
        import jakarta.ws.rs.Path;
        import java.time.Clock;

        @RequestScoped
        @Path("/audit")
        public class AuditResource {
          @Inject
          @Named("kafka")
          AuditSink sink;

          @Inject
          Clock clock;

          @GET
          public String ping() { return "ok"; }
        }
      `,

      // ==================== 3. Angular Frontend App (inject(), InjectionToken, useClass, useFactory) ====================
      'portal-ui/package.json': JSON.stringify({
        name: 'portal-ui',
        dependencies: { '@angular/core': '^19.0.0' },
      }),
      'portal-ui/angular.json': JSON.stringify({
        version: 1,
        projects: { 'portal-ui': { root: '', sourceRoot: 'src' } },
      }),
      'portal-ui/src/app/core/auth.port.ts': `
        import { InjectionToken } from '@angular/core';

        export abstract class AuthPort {
          abstract currentToken(): string | null;
        }

        export interface ApiSettings {
          timeoutMs: number;
        }

        export const API_SETTINGS = new InjectionToken<ApiSettings>('API_SETTINGS');
      `,
      'portal-ui/src/app/core/jwt-auth.service.ts': `
        import { Injectable } from '@angular/core';
        import { AuthPort } from './auth.port';

        @Injectable({ providedIn: 'root' })
        export class JwtAuthService extends AuthPort {
          override currentToken() { return 'jwt'; }
        }
      `,
      'portal-ui/src/app/app.config.ts': `
        import { API_SETTINGS, AuthPort } from './core/auth.port';
        import { JwtAuthService } from './core/jwt-auth.service';

        export const appConfig = {
          providers: [
            { provide: AuthPort, useClass: JwtAuthService },
            { provide: API_SETTINGS, useFactory: () => ({ timeoutMs: 5000 }) },
          ],
        };
      `,
      'portal-ui/src/app/checkout/checkout.component.ts': `
        import { Component, inject } from '@angular/core';
        import { API_SETTINGS, AuthPort } from '../core/auth.port';

        @Component({ selector: 'app-checkout', template: '' })
        export class CheckoutComponent {
          private readonly auth = inject(AuthPort);
          private readonly settings = inject(API_SETTINGS);
        }
      `,
    });

    const engine = new SysGraphEngine({
      rootPaths: [diWorkspace],
      initialDiffMode: 'off',
    });
    const graph = await engine.rebuild();

    const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)!;
    const hasInjectEdge = (fromLabel: string, toLabel: string, expectedSubstring?: string) =>
      graph.edges.some(
        (e) =>
          e.kind === 'injects' &&
          !e.lifted &&
          e.from === byLabel(fromLabel)?.id &&
          e.to === byLabel(toLabel)?.id &&
          (!expectedSubstring ||
            e.label?.includes(expectedSubstring) ||
            (Array.isArray(e.metadata.bindings) &&
              (e.metadata.bindings as string[]).some((b) => b.includes(expectedSubstring)))),
      );

    // 1. Spring + Custom @UseCase stereotype + @Primary + List<T> multi-binding + @Bean producer
    const placeOrderNode = byLabel('PlaceOrderUseCase.java');
    const stripeNode = byLabel('StripePaymentGateway.java');
    const fallbackNode = byLabel('FallbackPaymentGateway.java');
    const invValNode = byLabel('InventoryValidator.java');
    const fraudValNode = byLabel('FraudValidator.java');
    const beansCfgNode = byLabel('HttpBeansConfig.java');

    expect(placeOrderNode.tags).toContain('di-provider');
    expect(placeOrderNode.tags).toContain('di-consumer');
    expect(stripeNode.tags).toContain('di-provider');
    expect(stripeNode.tags).toContain('di-consumer');
    expect(beansCfgNode.tags).toContain('di-provider');

    // @Primary selects StripePaymentGateway over FallbackPaymentGateway for single PaymentGateway injection
    expect(hasInjectEdge('PlaceOrderUseCase.java', 'StripePaymentGateway.java', 'DI: PaymentGateway')).toBe(true);
    expect(hasInjectEdge('PlaceOrderUseCase.java', 'FallbackPaymentGateway.java')).toBe(false);

    // List<OrderValidator> multi-binding wires PlaceOrderUseCase to BOTH validator implementations!
    expect(hasInjectEdge('PlaceOrderUseCase.java', 'InventoryValidator.java', 'DI: OrderValidator')).toBe(true);
    expect(hasInjectEdge('PlaceOrderUseCase.java', 'FraudValidator.java', 'DI: OrderValidator')).toBe(true);

    // @Bean WebClient producer in HttpBeansConfig wires to StripePaymentGateway
    expect(hasInjectEdge('StripePaymentGateway.java', 'HttpBeansConfig.java', '@Bean WebClient')).toBe(true);

    // 2. Jakarta CDI (@ApplicationScoped, @RequestScoped, @Inject, @Named, @Produces)
    const auditResource = byLabel('AuditResource.java');
    const kafkaSink = byLabel('KafkaAuditSink.java');
    const clockProducer = byLabel('AuditClockProducer.java');

    expect(auditResource.tags).toContain('di-provider');
    expect(auditResource.tags).toContain('di-consumer');
    expect(kafkaSink.tags).toContain('di-provider');
    expect(clockProducer.tags).toContain('di-provider');

    expect(hasInjectEdge('AuditResource.java', 'KafkaAuditSink.java', 'DI: AuditSink')).toBe(true);
    expect(hasInjectEdge('AuditResource.java', 'AuditClockProducer.java', '@Produces Clock')).toBe(true);

    // 3. Angular (@Component, @Injectable, inject(), InjectionToken, useClass, useFactory)
    const checkoutComp = byLabel('checkout.component.ts');
    const jwtAuthSvc = byLabel('jwt-auth.service.ts');
    const appConfigTs = byLabel('app.config.ts');

    expect(checkoutComp.tags).toContain('di-provider');
    expect(checkoutComp.tags).toContain('di-consumer');
    expect(jwtAuthSvc.tags).toContain('di-provider');
    expect(appConfigTs.tags).toContain('di-provider');

    expect(hasInjectEdge('checkout.component.ts', 'jwt-auth.service.ts', 'DI: AuthPort')).toBe(true);
    expect(hasInjectEdge('checkout.component.ts', 'app.config.ts', 'useFactory API_SETTINGS')).toBe(true);

    // Lifted Tier 2 DI `injects` edges exist (e.g. Angular `checkout` -> `core`, Spring `app` -> `adapter`)
    expect(graph.edges.some((e) => e.kind === 'injects' && e.lifted)).toBe(true);
  });
});
