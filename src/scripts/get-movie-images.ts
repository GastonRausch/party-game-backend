import axios from 'axios';
import fs from 'fs';
import dotenv from 'dotenv';

dotenv.config();

async function getMoviePoster(movieTitle: string): Promise<string | null> {
  try {
    const apiKey = process.env.OMDB_API_KEY;
    const response = await axios.get(`http://www.omdbapi.com/`, {
      params: {
        t: movieTitle,
        apikey: apiKey,
      },
    });

    if (
      response.data &&
      response.data.Poster &&
      response.data.Poster !== 'N/A'
    ) {
      return response.data.Poster;
    } else {
      console.warn(`No poster found for "${movieTitle}"`);
      return null;
    }
  } catch (error) {
    console.error(`Error fetching poster for "${movieTitle}":`, error);
    return null;
  }
}

async function getMovieTitles(): Promise<string[]> {
  try {
    const response = fs.readFileSync(
      './src/data/guess-the-movie-data.json',
      'utf-8',
    );
    const moviesData: { title: string }[] = JSON.parse(response);
    return moviesData.map((movie: any) => movie.title);
  } catch (error) {
    console.error('Error reading movie data:', error);
    return [];
  }
}

async function addPosterToMovie(movieTitle: string, posterUrl: string) {
  try {
    const filePath = './src/data/guess-the-movie-data.json';
    const data = fs.readFileSync(filePath, 'utf-8');
    const moviesData: any[] = JSON.parse(data);

    const movieIndex = moviesData.findIndex(
      (movie) => movie.title === movieTitle,
    );

    if (movieIndex !== -1) {
      moviesData[movieIndex].image = posterUrl;
      fs.writeFileSync(filePath, JSON.stringify(moviesData, null, 2), 'utf-8');
      console.log(`Poster added for "${movieTitle}"`);
    } else {
      console.warn(`Movie "${movieTitle}" not found in data.`);
    }
  } catch (error) {
    console.error(`Error updating poster for "${movieTitle}":`, error);
  }
}

async function main() {
  const movie_titles = await getMovieTitles();
  for (const movie of movie_titles) {
    const posterUrl = await getMoviePoster(movie);
    if (posterUrl) {
      await addPosterToMovie(movie, posterUrl);
    }
  }
}

main();
