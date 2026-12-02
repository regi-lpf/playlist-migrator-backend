import 'dotenv/config';

export default {
  schema: './src/db/schema.js',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL || 'postgresql://s2y:s2y_dev_password@localhost:5432/s2y'
  }
};
