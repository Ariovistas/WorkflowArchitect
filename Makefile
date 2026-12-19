# Convenience targets. Everything here also works through npm scripts.
.PHONY: install check lint test demo serve web e2e screenshots docker up down clean

install:
	npm ci
	npm run web:install

check: lint test

lint:
	npm run lint

test:
	npm test

demo:
	npm run demo

web:
	npm run web:build

serve: web
	npm run serve

e2e: web
	npm --prefix e2e ci
	npm run e2e

screenshots: web
	node e2e/run.mjs --project=screenshots

docker:
	docker build -t workflowarchitect:local .

up:
	docker compose up --build -d

down:
	docker compose down

clean:
	rm -rf dist apps/web/dist e2e/out workflowarchitect-demo-out .workflowarchitect-data
