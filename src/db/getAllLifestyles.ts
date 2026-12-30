import sql from 'mssql';
import { connect } from './connect.js';

export interface Lifestyle {
  GenreID: number;
  GenreTitle: string;
  GenreDescription: string | null;
}

export async function getAllLifestyles(connStr: string): Promise<Lifestyle[]> {
  if (!connStr) throw new Error('Connection string required');
  const pool: any = await connect(connStr);

  try {
    const req = pool.request();

    // Quick check: ensure expected table exists to provide a helpful error if not
    const check = await req.query("SELECT OBJECT_ID('dbo.tbGenre') AS objId");
    if (!check.recordset || !check.recordset[0] || !check.recordset[0].objId) {
      const tbls = await req.query("SELECT name FROM sys.tables ORDER BY name");
      const found = Array.isArray(tbls.recordset) ? tbls.recordset.map((r: any) => r.name).slice(0,20) : [];
      throw new Error(`Expected table 'tbGenre' not found in database. Available tables: ${found.join(', ')}. Ensure the connection string points to the correct database and the schema/objects exist.`);
    }

    const query = `
      SELECT 
        GenreID,
        GenreTitle,
        GenreDescription
      FROM tbGenre
      WHERE (IsActive IS NULL OR IsActive = 'true')
      ORDER BY GenreTitle ASC
    `;

    const result = await req.query(query);
    
    // Process results
    const lifestyles: Lifestyle[] = result.recordset.map((r: any) => ({
      GenreID: r.GenreID != null ? Number(r.GenreID) : null,
      GenreTitle: r.GenreTitle ?? null,
      GenreDescription: r.GenreDescription ?? null
    }));

    return lifestyles;
  } finally {
  }
}
