"""Disposable PostgreSQL only. No .env, existing database, or network credentials."""
import concurrent.futures
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
BIN = pathlib.Path(os.environ.get('MAHSHAR_PG_BIN', '/home/gurka/.local/state/mahshar-canary/pg/lib/postgresql/16/bin'))
ENV = {key: value for key, value in os.environ.items() if not any(secret in key for secret in ('SUPABASE', 'DATABASE', 'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'SERVICE_ROLE'))}
ENV['LD_LIBRARY_PATH'] = str(BIN.parents[2] / 'x86_64-linux-gnu')
MIGRATION = sorted((ROOT / 'supabase/migrations').glob('*_free_api_worker_replacement.sql'))[-1]

with tempfile.TemporaryDirectory(prefix='mahshar-worker-replacement-') as temp:
    root = pathlib.Path(temp)
    def run(args, **kwargs):
        return subprocess.run([str(arg) for arg in args], env=ENV, text=True, capture_output=True, check=True, timeout=60, **kwargs)
    def sql(query, database='postgres'):
        try:
            return run([BIN/'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-h', root, '-p', '55476', '-U', 'worker_test', '-d', database], input=query).stdout.strip()
        except subprocess.CalledProcessError as error:
            raise RuntimeError(error.stderr) from error
    run([BIN/'initdb', '-D', root/'data', '-U', 'worker_test', '-A', 'trust', '--no-sync'])
    try:
        run([BIN/'pg_ctl', '-D', root/'data', '-l', root/'postgres.log', '-o', f"-k {root} -p 55476 -c listen_addresses=''", '-w', 'start'])
        sql('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;')
        core = ['20240626000000_core_schema_baseline.sql', '20240627_discovery.sql',
                '20260926000300_agent_listing_metadata.sql', '20261001000100_admin_worker_foundation.sql',
                '20261002000100_admin_worker_discovery_v1.sql']
        for name in core:
            sql((ROOT/'supabase/migrations'/name).read_text())
        sql("ALTER TABLE public.api_listings ADD COLUMN method text NOT NULL DEFAULT 'GET',ADD COLUMN verified_at timestamptz,ADD COLUMN expected_status_codes integer[],ADD COLUMN consecutive_transient_count integer NOT NULL DEFAULT 0")
        old = sorted((ROOT/'supabase/migrations').glob('20261025*_free_api_*.sql'))
        old += [ROOT/'supabase/migrations/20261026104737_free_api_pipeline_contract.sql']
        for migration in old:
            sql(migration.read_text())
        # Historical Testnet-like fixture and another module's records must survive.
        sql("INSERT INTO public.api_listings(name,description,category,endpoint_url,price_per_call,payment_model,source,is_active,seller_wallet,auth_type) VALUES ('Historical fixture','History','Other','https://history.example.org/books',0.001,'pay-per-call','discovery',false,'0x1111111111111111111111111111111111111111','public')")
        before = sql("SELECT md5(row_to_json(t)::text) FROM public.api_listings t")
        sql("CREATE TABLE public.other_module_fixture(id integer PRIMARY KEY); INSERT INTO public.other_module_fixture VALUES(7)")
        # Clone old schema to prove cleanup fails closed for external dependencies and linked products.
        sql('CREATE DATABASE dependency_guard TEMPLATE postgres')
        sql('CREATE TABLE public.foreign_worker_dependency(candidate uuid REFERENCES public.free_api_candidates(id))', 'dependency_guard')
        try:
            sql(MIGRATION.read_text(), 'dependency_guard')
            raise AssertionError('External dependency must block cleanup')
        except RuntimeError as error:
            assert 'depend' in str(error), str(error)
        assert sql("SELECT to_regclass('public.free_api_candidates') IS NOT NULL", 'dependency_guard') == 't'
        sql('CREATE DATABASE listing_guard TEMPLATE postgres')
        sql("INSERT INTO public.free_api_candidates(canonical_endpoint,name,provider,endpoint_url,source_type,source_url,listing_id) SELECT endpoint_url,name,'history',endpoint_url,'historical_listing','fixture',id FROM public.api_listings", 'listing_guard')
        try:
            sql(MIGRATION.read_text(), 'listing_guard')
            raise AssertionError('Historical listing evidence must block cleanup')
        except RuntimeError as error:
            assert 'Historical listing references' in str(error), str(error)
        # The approved migration is applied only to this disposable fresh cluster.
        sql(MIGRATION.read_text())
        assert sql("SELECT md5(row_to_json(t)::text) FROM public.api_listings t") == before
        assert sql('SELECT id FROM public.other_module_fixture') == '7'
        assert sql("SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname LIKE 'free_api_%'") == '0'
        assert sql("SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'free_api_%'") == '0'
        for table in ('free_worker_state', 'free_worker_apis'):
            assert sql(f"SELECT relrowsecurity FROM pg_class WHERE oid='public.{table}'::regclass") == 't'
            for role in ('anon', 'authenticated'):
                assert sql(f"SELECT has_table_privilege('{role}','public.{table}','SELECT')") == 'f'
        assert sql("SELECT has_function_privilege('anon','public.free_worker_control(text)','EXECUTE')") == 'f'
        assert sql("SELECT has_function_privilege('service_role','public.free_worker_control(text)','EXECUTE')") == 't'
        generation = sql("SELECT (public.free_worker_control('start')).generation")
        sql("UPDATE public.free_worker_state SET discovery_done=true")
        for index in range(9):
            identifier = f'{index:064x}'
            payload = json.dumps({'id': identifier, 'name': f'API {index}'})
            sql(f"INSERT INTO public.free_worker_apis(id,provider_id,name,documentation_url,lead) VALUES('{identifier}','fixture','API {index}','https://fixture.example.org/{index}','{payload}')")
        def claim():
            return json.loads(sql(f"SELECT coalesce(json_agg(c),'[]') FROM public.free_worker_claim('{generation}') c"))
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            batches = list(pool.map(lambda _: claim(), range(4)))
        rows = [row for batch in batches for row in batch]
        assert len(rows) == 9 and len({row['id'] for row in rows}) == 9
        sql("SELECT public.free_worker_control('stop')")
        assert claim() == []
        first = rows[0]
        result = json.dumps({'technical': 'PASSED', 'freeAccess': 'VERIFIED', 'permission': 'UNKNOWN', 'termsChecked': True, 'retryAt': None})
        assert sql(f"SELECT public.free_worker_save('{first['id']}','{first['token']}','{result}')") == 't'
        assert sql(f"SELECT public.free_worker_save('{first['id']}','{first['token']}','{result}')") == 'f'
        # Reclaim a crashed old lease; old tokens cannot overwrite new work.
        sql("UPDATE public.free_worker_apis SET lease_until=now()-interval '1 minute' WHERE token IS NOT NULL")
        resumed = sql("SELECT (public.free_worker_control('resume')).generation")
        new_rows = json.loads(sql(f"SELECT json_agg(c) FROM public.free_worker_claim('{resumed}') c"))
        assert first['id'] not in [row['id'] for row in new_rows]
        for row in rows[1:]:
            if row['id'] in [new['id'] for new in new_rows]:
                assert sql(f"SELECT public.free_worker_save('{row['id']}','{row['token']}','{result}')") == 'f'
        assert sql('SELECT count(*) FROM public.api_listings') == '1'
        assert sql("SELECT md5(row_to_json(t)::text) FROM public.api_listings t") == before
        sql('TRUNCATE public.free_worker_apis; UPDATE public.free_worker_state SET status=\'stopped\',discovery_done=false')
        sql((ROOT/'supabase/migrations/20261027184622_free_api_worker_admin_phase1.sql').read_text())
        if os.environ.get('FREE_WORKER_PHASE2'):
            sql((ROOT/'supabase/migrations/20261027193455_free_api_worker_discovery_sources.sql').read_text())
            # Autonomous next pass releases only due unfinished retries, never completed work.
            generation = sql("SELECT (public.free_worker_control('start')).generation")
            checkpoint = json.dumps({'source': 8, 'urls': [], 'seen': [], 'refreshAt': '2020-01-01T00:00:00Z', 'stats': {}})
            progress = json.dumps({'source': 0, 'urls': [], 'seen': [], 'refreshAt': None, 'stats': {}})
            sql(f"UPDATE public.free_worker_state SET discovery='{checkpoint}'")
            for number, interval in [(1, '-1 minute'), (2, '1 hour')]:
                sql(f"INSERT INTO public.free_worker_apis(id,provider_id,name,documentation_url,lead,last_generation,retry_at) VALUES('{number:064x}','retry-fixture','Retry fixture','https://retry.example.org/{number}','{{\"id\":\"{number:064x}\"}}','{generation}',now()+interval '{interval}')")
            assert sql(f"SELECT public.free_worker_discovery_save('{generation}','{progress}','[]','[]',NULL,'{checkpoint}')") == 't'
            assert sql(f"SELECT last_generation IS NULL FROM public.free_worker_apis WHERE id='{1:064x}'") == 't'
            assert sql(f"SELECT last_generation='{generation}' FROM public.free_worker_apis WHERE id='{2:064x}'") == 't'
            def duplicate_result(number):
                return sql(f"UPDATE public.free_worker_apis SET result='{{\"endpoint\":\"https://retry.example.org/books?q={number}\"}}' WHERE id='{number:064x}'")
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                list(pool.map(duplicate_result, [1, 2]))
            assert sql("SELECT count(*) FROM public.free_worker_apis WHERE lead->>'duplicateOf' IS NOT NULL") == '1'
            sql("TRUNCATE public.free_worker_apis; UPDATE public.free_worker_state SET status='stopped',discovery=NULL,discovery_done=false")
        baseline_product = sql("SELECT md5(row_to_json(t)::jsonb::text) FROM public.api_listings t")
        sql((ROOT/'supabase/migrations/20261027212210_free_api_worker_bulk_listing.sql').read_text())
        sql((ROOT/'supabase/migrations/20261027214854_free_api_worker_owner_rights_confirmation.sql').read_text())
        integration_env = dict(ENV, FREE_WORKER_TEST_SOCKET=str(root), FREE_WORKER_TEST_PSQL=str(BIN/'psql'))
        if os.environ.get('FREE_WORKER_BROWSER') == '1':
            integration_env['FREE_WORKER_PLAYWRIGHT_MODULE'] = str(next((pathlib.Path.home()/'.npm/_npx').glob('*/node_modules/playwright')))
        integration = subprocess.run(['node', '--require', './tests/free-api-worker/phase3-register.cjs' if os.environ.get('FREE_WORKER_PHASE3') else './tests/free-api-worker/integration-register.cjs', '--import', 'tsx',
                                      'tests/free-api-worker/phase3.test.ts' if os.environ.get('FREE_WORKER_PHASE3') else 'tests/free-api-worker/phase2.test.ts' if os.environ.get('FREE_WORKER_PHASE2') else 'tests/free-api-worker/phase1.test.ts' if os.environ.get('FREE_WORKER_PHASE1') else 'tests/free-api-worker/integration.test.ts'], cwd=ROOT, env=integration_env,
                                     text=True, stdout=sys.stdout, stderr=sys.stdout, timeout=43200 if os.environ.get('FREE_WORKER_PHASE2') == 'live' else 1200)
        if integration.returncode:
            raise RuntimeError('Integration test failed; see streamed output above')
        assert sql("SELECT md5((row_to_json(t)::jsonb - 'free_worker_candidate_id' - 'owner_rights_confirmation')::text) FROM public.api_listings t WHERE free_worker_candidate_id IS NULL") == baseline_product
        print('PASS: complete legacy migration chain → replacement; dependency/listing rollback; history preservation; RLS; concurrent claims; Stop/Resume; crash recovery; stale-token fencing; shared products unchanged; any Phase 3 listings are disposable fixtures only')
    finally:
        subprocess.run([str(BIN/'pg_ctl'), '-D', str(root/'data'), '-m', 'immediate', '-w', 'stop'], env=ENV, capture_output=True)
