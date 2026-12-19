"""Measure the targeted Dashboard SQL on a disposable socket-only PostgreSQL."""
import json
import os
import pathlib
import shutil
import subprocess
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
configured = os.environ.get('MAHSHAR_PG_BIN')
if configured:
    BIN = pathlib.Path(configured)
elif shutil.which('initdb'):
    BIN = pathlib.Path(shutil.which('initdb')).resolve().parent
elif shutil.which('pg_config'):
    BIN = pathlib.Path(subprocess.run([shutil.which('pg_config'), '--bindir'], check=True, text=True, capture_output=True).stdout.strip())
else:
    BIN = pathlib.Path('/home/gurka/.local/state/mahshar-canary/pg/lib/postgresql/16/bin')
    if not BIN.is_dir():
        raise RuntimeError('PostgreSQL tools not found; install PostgreSQL or set MAHSHAR_PG_BIN')

ENV = dict(os.environ)
bundled_lib = BIN.parents[2] / 'x86_64-linux-gnu'
if bundled_lib.is_dir():
    ENV['LD_LIBRARY_PATH'] = str(bundled_lib)

SELLER = '0x' + 'a' * 40
IDS = [f'00000000-0000-4000-8000-{index + 1:012x}' for index in range(5000)]

with tempfile.TemporaryDirectory(prefix='mahshar-dashboard-targeted-pg-') as temporary:
    root = pathlib.Path(temporary)
    data = root / 'data'

    def run(args, **kwargs):
        return subprocess.run([str(value) for value in args], env=ENV, check=True, text=True, capture_output=True, timeout=120, **kwargs)

    run([BIN / 'initdb', '-D', data, '-U', 'dashboard_test', '-A', 'trust', '--no-sync'])
    started = False
    try:
        run([BIN / 'pg_ctl', '-D', data, '-l', root / 'postgres.log', '-o', f"-k {root} -p 55464 -c listen_addresses=''", '-w', 'start'])
        started = True

        def sql(statement: str) -> str:
            try:
                return run([BIN / 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', root, '-p', '55464',
                            '-U', 'dashboard_test', '-d', 'postgres'], input=statement).stdout.strip()
            except subprocess.CalledProcessError as error:
                raise RuntimeError(f'PostgreSQL failed: {error.stderr}\nSQL:\n{statement[:4000]}') from error

        sql('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;')
        migrations = sorted((ROOT / 'supabase/migrations').glob('*.sql'), key=lambda path: path.name.split('_', 1)[0])
        core = [migration for migration in migrations if migration.name.split('_', 1)[0] <= '20260928000300']
        for migration in core:
            sql('BEGIN;\n' + migration.read_text() + '\nCOMMIT;')
        sql('GRANT USAGE ON SCHEMA public TO service_role; GRANT SELECT ON ALL TABLES IN SCHEMA public TO service_role;')
        for filename in [
            '20261113000100_dashboard_scalable_reads.sql',
            '20261114000100_dashboard_rpc_acl_hardening.sql',
            '20261115000200_dashboard_targeted_statistics.sql',
        ]:
            migration = ROOT / 'supabase/migrations' / filename
            sql('BEGIN;\n' + migration.read_text() + '\nCOMMIT;')

        listing_values = ','.join(
            f"('{api_id}','API {index}','fixture','Data',1,'pay-per-call','{SELLER}','public','https://example.com',true,'2026-01-01T00:00:00Z')"
            for index, api_id in enumerate(IDS)
        )
        sql("INSERT INTO public.api_listings(id,name,description,category,price_per_call,payment_model,seller_wallet,auth_type,endpoint_url,is_active,created_at) VALUES " + listing_values + ';')
        purchase_values = ','.join(
            f"('{api_id}','{api_id}',1,0.9,'2026-01-01T00:00:00Z','tx-{index}')"
            for index, api_id in enumerate(IDS)
        )
        sql("INSERT INTO public.purchases(api_id,buyer_wallet,amount_usdc,seller_share_usdc,created_at,tx_hash) VALUES " + purchase_values + ';')
        call_values = ','.join(
            f"('{api_id}','{api_id}',10,true,'pay-per-call','2026-01-01T00:00:00Z')"
            for api_id in IDS
        )
        sql("INSERT INTO public.api_calls(api_id,buyer_wallet,latency_ms,success,payment_type,created_at) VALUES " + call_values + ';')
        sql(f"INSERT INTO public.seller_withdrawals(seller_wallet,network_id,amount_usdc,net_amount_usdc,gas_cost_usdc,burn_intent,attestation,attestation_signature,status) VALUES('{SELLER}','eip155:5042',1,0.99,0.01,'{{}}','attestation','signature','pending_mint');")

        def array_literal(count):
            return 'ARRAY[]::uuid[]' if count == 0 else 'ARRAY[' + ','.join(f"'{api_id}'::uuid" for api_id in IDS[:count]) + ']'

        def explain(function_sql):
            plan = json.loads(sql(f"SET ROLE service_role; EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT {function_sql};"))[0]
            return {
                'execution_ms': plan['Execution Time'],
                'shared_read_blocks': plan.get('Plan', {}).get('Shared Read Blocks', 0),
                'shared_hit_blocks': plan.get('Plan', {}).get('Shared Hit Blocks', 0),
            }

        measurements = []
        for count in [0, 100, 109, 1000, 5000]:
            selected = min(count, 100)
            ids = array_literal(selected)
            stats_sql = f"public.dashboard_seller_statistics_for_apis('{SELLER}', {ids})"
            stats = json.loads(sql(f"SET ROLE service_role; SELECT {stats_sql};"))
            stats_bytes = int(sql(f"SET ROLE service_role; SELECT pg_column_size({stats_sql});"))
            plan = explain(stats_sql)
            assert stats['total_calls'] == 5000, stats
            assert stats['listing_count'] == 5000, stats
            assert stats['active_listing_count'] == 5000, stats
            assert stats['accumulated_share'] == 4500, stats
            assert stats['in_flight_withdrawals'] == 1, stats
            assert stats['withdrawable_balance'] == 4499, stats
            assert len(stats['earnings_by_api']) == selected, (count, stats)
            measurements.append({
                'seller_apis': count,
                'selected_api_ids': selected,
                'financial_egress_bytes': stats_bytes,
                **plan,
            })

        selected_ids = array_literal(100)
        earnings_sql = f"public.dashboard_seller_earnings_for_apis('{SELLER}', {selected_ids})"
        groups_sql = f"public.dashboard_seller_call_groups_for_apis('{SELLER}', {selected_ids}, 20)"
        earnings = json.loads(sql(f"SET ROLE service_role; SELECT {earnings_sql};"))
        groups = json.loads(sql(f"SET ROLE service_role; SELECT {groups_sql};"))
        assert len(earnings['earnings_by_api']) == 100, earnings
        assert len(groups['groups']) == 100, groups
        activity_metrics = {
            'earnings_selected_100_response_bytes': int(sql(f"SET ROLE service_role; SELECT pg_column_size({earnings_sql});")),
            'earnings_selected_100_execution_ms': explain(earnings_sql)['execution_ms'],
            'activity_selected_100_response_bytes': int(sql(f"SET ROLE service_role; SELECT pg_column_size({groups_sql});")),
            'activity_selected_100_execution_ms': explain(groups_sql)['execution_ms'],
        }

        assert sql("SELECT has_function_privilege('anon','public.dashboard_seller_statistics_for_apis(text,uuid[])','EXECUTE');") == 'f'
        assert sql("SELECT has_function_privilege('authenticated','public.dashboard_seller_call_groups_for_apis(text,uuid[],integer)','EXECUTE');") == 'f'
        assert sql("SELECT has_function_privilege('service_role','public.dashboard_seller_statistics_for_apis(text,uuid[])','EXECUTE');") == 't'
        assert sql("SELECT has_function_privilege('service_role','public.dashboard_seller_earnings_for_apis(text,uuid[])','EXECUTE');") == 't'
        assert sql("SELECT has_function_privilege('service_role','public.dashboard_seller_call_groups_for_apis(text,uuid[],integer)','EXECUTE');") == 't'
        print('TARGETED_POSTGRES_MEASUREMENTS ' + json.dumps({'scenarios': measurements, 'activity': activity_metrics}, separators=(',', ':')))
    finally:
        if started:
            subprocess.run([str(BIN / 'pg_ctl'), '-D', str(data), '-m', 'immediate', '-w', 'stop'], env=ENV, check=True, capture_output=True, text=True, timeout=30)
