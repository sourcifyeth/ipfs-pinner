-- Mainnet contracts with an exact runtime match and a pinnable metadata file:
-- 8 whose metadata has non-ASCII text, 8 others.
WITH m AS (
  SELECT vc.compilation_id, cd.chain_id, CONCAT('0x', TO_HEX(cd.address)) AS address,
    REGEXP_CONTAINS(TO_JSON_STRING(md.metadata), r'\\u[0-9a-f]{4}|[^\x00-\x7F]') AS non_ascii
  FROM `sourcify-project.sourcify.public_sourcify_matches` sm
  JOIN `sourcify-project.sourcify.public_verified_contracts` vc ON vc.id = sm.verified_contract_id
  JOIN `sourcify-project.sourcify.public_contract_deployments` cd ON cd.id = vc.deployment_id
  JOIN `sourcify-project.sourcify.public_compiled_contracts_metadata` md ON md.compilation_id = vc.compilation_id
  WHERE sm.runtime_match = 'perfect' AND cd.chain_id = 1
    AND JSON_VALUE(md.metadata, '$.language') = 'Solidity'
    AND STARTS_WITH(JSON_VALUE(md.metadata, '$.compiler.version'), '0.8.')
    AND IFNULL(JSON_VALUE(md.metadata, '$.settings.metadata.bytecodeHash'), 'ipfs') = 'ipfs'
)
(SELECT * FROM m WHERE non_ascii ORDER BY FARM_FINGERPRINT(address) LIMIT 8)
UNION ALL
(SELECT * FROM m WHERE NOT non_ascii ORDER BY FARM_FINGERPRINT(address) LIMIT 8)
